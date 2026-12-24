import { z } from 'zod';

import { type Actor } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { discordGiftConfig, discordGiftEnabled } from './discord-gift-config';
import { partner, partnerBalance } from './discord-gift-partner';

/**
 * แคตตาล็อกของตกแต่ง Discord: ดึงจากผู้ให้บริการเก็บลง discord_gift_catalog แล้วหน้าร้านอ่านจาก view discord_gift_shop
 *   ดึงใหม่โดย: cron discord-gift-catalog (jobs/index.ts) · หลังมีคนเปิดหน้าร้าน (app/api/v1/discord-gifts/route.ts) · ก่อนซื้อ
 */
export const DISCORD_KINDS = ['bundle', 'decoration', 'effect', 'nameplate', 'frame'] as const;
export type DiscordKind = (typeof DISCORD_KINDS)[number];

const PAGE_SIZE = 24;
const PROVIDER_PAGE = 250;
const NITRO = 9999;
const table = () => db().from('discord_gift_catalog');

const providerProduct = z.object({
  skuId: z.string().regex(/^\d{1,24}$/), productType: z.number(),
  nameTh: z.string().nullish(), nameEn: z.string().nullish(),
  categorySkuId: z.string().nullish(), categoryNameTh: z.string().nullish(), categoryNameEn: z.string().nullish(),
  previewUrl: z.string().nullish(), discordPriceThb: z.number().positive().nullish(),
  retailPriceThb: z.number().positive().nullish(), resellerPriceThb: z.number().positive(),
});
const providerPage = z.object({ items: z.array(providerProduct), total: z.number().optional() });
type ProviderProduct = z.infer<typeof providerProduct>;

// productType จากคู่มือ → หมวดในร้าน (3 และ 3000 = กรอบนอก)
const KIND_OF = new Map<number, DiscordKind>([[0, 'decoration'], [1, 'effect'], [2, 'nameplate'], [3, 'frame'], [3000, 'frame'], [1000, 'bundle']]);

const satang = (baht?: number | null) => baht ? Math.round(baht * 100) : null;

/** รับเฉพาะรูปจาก CDN ของ Discord (ตรงกับ CSP หน้าเว็บ) */
function imageUrl(value?: string | null) {
  const url = value && URL.parse(value);
  return url && !url.username && !url.password && ['https://cdn.discordapp.com', 'https://media.discordapp.net'].includes(url.origin)
    ? url.href : null;
}

const readPage = async (page: number) =>
  providerPage.parse(await partner(`/partner/products?page=${page}&limit=${PROVIDER_PAGE}`));

async function readAllProducts() {
  const first = await readPage(1);
  const items = [...first.items];
  if (first.total !== undefined) {
    const pages = Math.ceil(first.total / PROVIDER_PAGE);
    if (pages > 40) throw errors.conflict('discord_gift_catalog_too_large', 'ตรวจแคตตาล็อก Discord Gift ไม่ครบ');
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => readPage(i + 2)));
    for (const page of rest) items.push(...page.items);
  } else {
    let last = first;
    for (let page = 2; last.items.length === PROVIDER_PAGE; page++) {
      if (page > 40) throw errors.conflict('discord_gift_catalog_too_large', 'ตรวจแคตตาล็อก Discord Gift ไม่ครบ');
      last = await readPage(page);
      items.push(...last.items);
    }
  }
  return items;
}

const toRow = (item: ProviderProduct, kind: DiscordKind, position: number, checkedAt: string) => ({
  sku: item.skuId, kind, position,
  name: (item.nameTh?.trim() || item.nameEn?.trim() || item.skuId).slice(0, 120),
  name_en: item.nameEn?.trim().slice(0, 120) || null,
  category_id: item.categorySkuId?.trim() || null,
  category: (item.categoryNameTh?.trim() || item.categoryNameEn?.trim() || '').slice(0, 120) || null,
  image_url: imageUrl(item.previewUrl),
  reference_satang: satang(item.discordPriceThb), retail_satang: satang(item.retailPriceThb),
  cost_satang: Math.round(item.resellerPriceThb * 100), checked_at: checkedAt, listed: true,
});

let syncing: Promise<number> | null = null;

/** ดึงสินค้าทั้งหมด → อัปเดตเฉพาะข้อมูลจากผู้ให้บริการ (ราคา/สวิตช์ที่ร้านตั้งไม่ถูกแตะ)
 *  ราคาปลีกอัตโนมัติคิดจากทุนที่อัปเดตที่นี่ทันที → discord_gift_auto_price() ในฐานข้อมูล */
export function syncDiscordGiftCatalog() {
  // เรียกซ้อนกันในเครื่องเดียว = รอผลรอบเดียวกัน (ผู้ให้บริการจำกัด 60 ครั้ง/นาที)
  syncing ??= runSync().finally(() => { syncing = null; });
  return syncing;
}

async function runSync() {
  if (!(await discordGiftConfig()).apiKey) return 0;
  const rows = new Map<string, ReturnType<typeof toRow>>();
  const checkedAt = new Date().toISOString();
  for (const item of await readAllProducts()) {
    const kind = KIND_OF.get(item.productType);
    if (kind && item.productType !== NITRO && !rows.has(item.skuId)) rows.set(item.skuId, toRow(item, kind, rows.size, checkedAt));
  }
  const all = [...rows.values()];
  for (let offset = 0; offset < all.length; offset += PROVIDER_PAGE) {
    const { error } = await table().upsert(all.slice(offset, offset + PROVIDER_PAGE), { onConflict: 'sku', defaultToNull: false });
    if (error) throw error;
  }
  // ชิ้นที่ไม่อยู่ในรอบนี้ = ผู้ให้บริการเลิกขายแล้ว → เอาออกจากหน้าร้าน
  if (all.length) {
    const { error } = await table().update({ listed: false }).eq('listed', true).lt('checked_at', checkedAt);
    if (error) throw error;
  }
  return all.length;
}

/** เวลาที่ตรวจราคาล่าสุด (null = ยังไม่เคยดึง) */
export async function lastCatalogCheck() {
  const [row] = unwrap<{ checked_at: string }[]>(await table().select('checked_at').order('checked_at', { ascending: false }).limit(1));
  return row?.checked_at ?? null;
}

// สถานะบอทล่าสุดในเครื่องนี้: หน้าร้านแสดงค่าที่จำไว้ ไม่รอผู้ให้บริการ
let delivery: { online: boolean; at: number } | null = null;
let refreshedAt = 0;

/** งานหลังตอบหน้าร้าน: แคตตาล็อกเก่ากว่า 10 นาทีดึงใหม่ + เช็กสถานะบอท (cron ของ GitHub มาช้าได้) ไม่เกินนาทีละครั้ง */
export async function refreshDiscordGiftShop() {
  if (Date.now() - refreshedAt < 60_000 || !(await discordGiftEnabled())) return;
  refreshedAt = Date.now();
  const results = await Promise.allSettled([
    partnerBalance().then(({ workerOnline }) => { delivery = { online: workerOnline, at: Date.now() }; }),
    lastCatalogCheck().then(async (at) => {
      if (!at || Date.now() - Date.parse(at) > 10 * 60_000) await syncDiscordGiftCatalog();
    }),
  ]);
  if (results.some((r) => r.status === 'rejected')) logger.warn('discord_gift.shop_refresh_failed');
}

const SORTS = { new: ['position', true], 'price-asc': ['price_satang', true], 'price-desc': ['price_satang', false], name: ['name', true] } as const;
const listQuery = z.object({
  kind: z.enum(DISCORD_KINDS).optional().catch(undefined),
  category: z.string().regex(/^\d{1,24}$/).optional().catch(undefined),
  // เจาะจงชิ้น คั่นด้วย , ไม่เกิน 5 (ลิงก์แชร์ชุดของห้องลองสวม) · รูปแบบผิด = 400 ไม่ใช่ได้สินค้าทั้งร้าน
  skus: z.string().regex(/^\d{1,24}(,\d{1,24}){0,4}$/).transform((value) => value.split(',')).optional(),
  q: z.string().trim().max(100).catch('').default(''),
  sort: z.enum(['new', 'price-asc', 'price-desc', 'name']).catch('new').default('new'),
  page: z.coerce.number().int().min(1).max(999).catch(1).default(1),
});

/** คำค้น → ตัวกรอง or=() ของ PostgREST: เหลือเฉพาะตัวอักษร/ตัวเลข คั่นด้วย % ("หูแมว (สีม่วง)" ที่คัดลอกมาจึงยังเจอ) */
export function searchFilter(q: string) {
  const words = q.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  if (!words.length) return null;
  return /^\d{10,24}$/.test(q) ? `sku.eq.${q}`
    : ['name', 'name_en', 'category'].map((column) => `${column}.ilike.%${words.join('%')}%`).join(',');
}

export type DiscordProduct = { sku: string; kind: DiscordKind; name: string; name_en: string | null; category: string | null;
  image_url: string | null; reference_satang: number | null; price_satang: number;
  /** ราคาปลีก ส่งให้ตัวแทนไว้เทียบกับราคาส่งที่ตัวเองจ่าย (ลูกค้าทั่วไป = null) */
  normal_satang: number | null };

/** GET /discord-gifts — สินค้าที่ซื้อได้จริงเท่านั้น · ตัวแทน (role reseller) เห็นราคาส่ง คนอื่นเห็นราคาปลีกอย่างเดียว */
export async function listDiscordGifts(actor: Actor | null, input: unknown) {
  const reseller = actor?.roles.includes('reseller') ?? false;
  const priceColumn = reseller ? 'reseller_satang' : 'price_satang';
  const query = listQuery.parse(input);
  const empty = { enabled: false, reseller, products: [] as DiscordProduct[], categories: [] as { id: string; name: string; items: number }[],
    page: 1, total: 0, total_pages: 1, delivery_online: null as boolean | null };
  if (!(await discordGiftEnabled())) return empty;
  const [sortColumn, ascending] = SORTS[query.sort];
  const column = sortColumn === 'price_satang' ? priceColumn : sortColumn;
  let rows = db().from('discord_gift_shop')
    .select('sku,kind,name,name_en,category,image_url,reference_satang,price_satang,reseller_satang', { count: 'exact' })
    .not(priceColumn, 'is', null);
  if (query.kind) rows = rows.eq('kind', query.kind);
  if (query.category) rows = rows.eq('category_id', query.category);
  if (query.skus) rows = rows.in('sku', query.skus);
  const filter = searchFilter(query.q);
  if (filter) rows = rows.or(filter);
  const from = (query.page - 1) * PAGE_SIZE;
  const [result, categories] = await Promise.all([
    rows.order(column, { ascending }).order('sku').range(from, from + PAGE_SIZE - 1),
    db().rpc('discord_gift_categories', { p_kind: query.kind ?? null }),
  ]);
  // ขอหน้าเกินจำนวนจริง: Supabase ตอบ PGRST103 → ถือว่าไม่มีรายการ
  const products = result.error?.code === 'PGRST103' ? [] : 
    unwrap<(Omit<DiscordProduct, 'normal_satang'> & { reseller_satang: number })[]>(result)
      .map(({ reseller_satang, ...row }): DiscordProduct => reseller
        ? { ...row, price_satang: reseller_satang, normal_satang: row.price_satang } : { ...row, normal_satang: null });
  const total = result.count ?? 0;
  return { enabled: true, reseller, products, categories: unwrap<typeof empty.categories>(categories),
    page: query.page, total, total_pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    delivery_online: delivery && Date.now() - delivery.at < 5 * 60_000 ? delivery.online : null };
}
