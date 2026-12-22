import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors, pageMeta, paginationSchema, rangeOf, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { securityLog } from '../../common/logger/security-log';
import { db } from '../../database/supabase.service';
import { invalidate } from '../../shared/cache/cache';
import { productService } from '../products/product.service';

import { makePreview } from './font-subset';
import { detectFontKind, FILE_KINDS, FONT_MIME, type FontFileKind, PREVIEW_KINDS } from './font-file';
import { originalOf, tierPrices } from './font.prices';
import { FONT_FILES_BUCKET, FONT_PREVIEW_BUCKET, activeTiers, fontService, maybe } from './font.service';
import type { AdminFontFilter, AdminFontList, AdminFontMissing, AdminFontPrice, AdminFontRow } from './types/font.type';

/**
 * หลังบ้านร้านฟอนต์ (สิทธิ์ products.manage / orders.manage) ← หน้าเว็บ components/features/admin/font-setup.tsx
 *   ไฟล์ตัวอย่าง (สาธารณะ) + ไฟล์ขาย (ส่วนตัว) · ข้อมูลหน้าฟอนต์ · ฟอนต์ในชุด · รายการใบอนุญาต + เพิกถอน
 */
// ช่องไฟล์: ตัวอย่างน้ำหนักปกติ/บาง/หนา (bucket สาธารณะ) + ไฟล์ขาย (bucket ส่วนตัว)
const slotSchema = z.enum(['preview', 'preview_thin', 'preview_bold', 'file']);
type Slot = z.infer<typeof slotSchema>;
type PreviewSlot = Exclude<Slot, 'file'>;
/** ช่องตัวอย่าง → คอลัมน์ใน font_details (migration 20270111000000_font_preview_weights.sql) */
const PREVIEW_COLUMN = {
  preview: 'preview_path',
  preview_thin: 'preview_thin_path',
  preview_bold: 'preview_bold_path',
} as const satisfies Record<PreviewSlot, string>;
const isPreview = (slot: Slot): slot is PreviewSlot => slot !== 'file';
type PreviewPaths = { preview_path: string | null; preview_thin_path: string | null; preview_bold_path: string | null };
const MAX_PREVIEW = 10 * 1024 * 1024;
const MAX_FILE = 50 * 1024 * 1024;

const detailsInput = z.object({
  file_format: z.string().trim().min(1).max(40).default('.TTF'),
  compatible_apps: z.string().trim().max(600).default(''),
  tags: z.array(z.string().trim().min(1).max(30)).max(20).default([]),
  // แถว "ฟอนต์แนะนำ" / ปักหมุด "ขายดี" บนหน้า /fonts (เฉพาะร้านฟอนต์)
  featured: z.boolean().default(false),
  bestseller: z.boolean().default(false),
  sample_text: z.string().trim().max(80).nullish().transform((v) => v || null),
  file_name: z
    .string()
    .trim()
    .max(120)
    .regex(/^[^/\\:*?"<>|]*$/, 'ชื่อไฟล์มีอักขระที่ใช้ไม่ได้')
    .nullish()
    .transform((v) => v || null),
  is_bundle: z.boolean().default(false),
  bundle_font_ids: z.array(z.uuid()).max(100).default([]),
});

const revokeInput = z.object({ reason: z.string().trim().min(3).max(300) });

async function fontProduct(productId: string) {
  if (!z.uuid().safeParse(productId).success) throw errors.notFound('สินค้า');
  const p = unwrap(
    await db().from('products').select('id, kind, name').eq('id', productId).maybeSingle(),
  ) as { id: string; kind: string; name: string } | null;
  if (!p) throw errors.notFound('สินค้า');
  if (p.kind !== 'font') throw errors.unprocessable('not_font', 'สินค้านี้ไม่ใช่ประเภทฟอนต์');
  return p;
}

// แบ่งหน้าตามลำดับคงที่ เพื่อไม่ตัดสมาชิกเดิมออกตอนบันทึกถ้าร้านมีฟอนต์เกินหนึ่งหน้า
async function bundleChoices(productId: string) {
  type Detail = { is_bundle: boolean; file_path: string | null };
  type Row = { id: string; name: string; status: string; details: Detail | Detail[] | null };
  const choices: { id: string; name: string; status: string; has_file: boolean }[] = [];
  const pageSize = 500;
  for (let start = 0; ; start += pageSize) {
    const rows = unwrap(
      await db()
        .from('products')
        .select('id, name, status, details:font_details(is_bundle, file_path)')
        .eq('kind', 'font')
        .neq('status', 'archived')
        .neq('id', productId)
        .order('name')
        .order('id')
        .range(start, start + pageSize - 1),
    ) as Row[];
    for (const { id, name, status, details } of rows) {
      // ฐานจำลองคืน relation ย้อนกลับเป็นอาร์เรย์ ส่วน Supabase คืนวัตถุกรณี 1:1
      const detail = Array.isArray(details) ? details[0] : details;
      if (!detail?.is_bundle) choices.push({ id, name, status, has_file: Boolean(detail?.file_path) });
    }
    if (rows.length < pageSize) return choices;
  }
}

/** ออกใบ/ปิดรายการที่รอไฟล์อยู่ (หลังแอดมินอัปไฟล์ขาย): คำสั่งซื้อที่มีฟอนต์นี้หรือชุดที่มีฟอนต์นี้ */
async function releasePending(productId: string) {
  const bundles = unwrap(
    await db().from('font_bundle_items').select('bundle_id').eq('font_id', productId),
  ) as { bundle_id: string }[];
  const productIds = [productId, ...bundles.map((b) => b.bundle_id)];
  const items = unwrap(
    await db()
      .from('order_items')
      .select('order_id, variant:product_variants!inner(product_id), order:orders!inner(paid_at, status)')
      .is('delivered_at', null)
      .in('variant.product_id', productIds)
      .in('order.status', ['paid', 'processing'])
      .limit(500),
  ) as { order_id: string }[];
  let issued = 0;
  for (const orderId of new Set(items.map((i) => i.order_id)))
    issued += await fontService.issueForOrder(orderId).catch(() => 0);
  return issued;
}

/**
 * ย่อฟอนต์เป็นไฟล์ตัวอย่าง (.woff2 เฉพาะตัวอักษรที่ใช้ ← font-subset.ts) แล้วเก็บใน bucket สาธารณะ font-previews
 * ย่อไม่ได้ (ไฟล์เสีย/รูปแบบแปลก) = คืน null ให้ผู้เรียกตัดสินใจเอง
 */
async function savePreview(productId: string, font: Uint8Array) {
  const made = await makePreview(font).catch((err: unknown) => {
    logger.warn('font_preview.subset_failed', { productId, err: String(err) });
    return null;
  });
  if (!made) return null;
  const path = `${productId}/${crypto.randomUUID()}.woff2`;
  const up = await db()
    .storage.from(FONT_PREVIEW_BUCKET)
    .upload(path, made.bytes, { contentType: FONT_MIME.woff2, upsert: false });
  if (up.error) {
    logger.warn('font_preview.upload_failed', { productId, err: up.error.message });
    return null;
  }
  return { path, before: made.before, after: made.after };
}

/* ---------- หน้าจัดการฟอนต์ /admin/fonts (สต๊อก + สร้าง/แก้ฟอนต์ในหน้าเดียว) ---------- */

// ข้อมูลฟอนต์ + ราคาตามประเภทสิทธิ์ ← ฟอร์ม components/features/admin/font-manager.tsx
const priceInput = z
  .object({
    tier_code: z.string().trim().min(1).max(40),
    sale_price_satang: z.number().int().positive().max(100_000_000),
    original_price_satang: z.number().int().positive().max(100_000_000).nullish(),
  })
  .refine((p) => !p.original_price_satang || p.original_price_satang > p.sale_price_satang, {
    message: 'ราคาเต็มต้องมากกว่าราคาขาย',
    path: ['original_price_satang'],
  });
const fontInput = z.object({
  name: z.string().trim().min(1).max(120),
  // ว่าง = สร้างจากชื่อให้เอง (ชื่อไทยล้วน = font-xxxxxx)
  slug: z
    .string()
    .trim()
    .max(80)
    .regex(/^[a-z0-9-]*$/, 'slug ใช้ a-z 0-9 และ - เท่านั้น')
    .nullish()
    .transform((v) => v || null),
  category_id: z.uuid('กรุณาเลือกเครือฟอนต์'),
  short_description: z.string().trim().max(160).nullish().transform((v) => v || null),
  description: z.string().trim().max(10_000).nullish().transform((v) => v || null),
  status: z.enum(['draft', 'active', 'archived']).default('draft'),
  // false (ค่าเริ่มต้น) = ใช้ราคากลางของแต่ละประเภท (font.prices.ts) · true = ตั้งราคาเองจาก prices
  custom_prices: z.boolean().default(false),
  // ใช้ราคากลาง: รหัสประเภทที่ฟอนต์นี้ "ไม่ขาย" (ที่เหลือขายทั้งหมด)
  off_tiers: z.array(z.string().trim().max(40)).max(20).default([]),
  prices: z.array(priceInput).max(20).default([]),
});
const listQuery = z.object({
  q: z.string().trim().max(60).optional(),
  filter: z.enum(['all', 'ready', 'not_ready', 'bundle', 'draft']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

type VariantRow = {
  id: string;
  code: string;
  name: string;
  active: boolean;
  sale_price_satang: number;
  original_price_satang: number | null;
};

/** slug จากชื่อ (ตัด a-z 0-9 ออกมา) · สั้นเกิน = font-สุ่ม · ซ้ำ = ต่อท้ายสุ่ม */
async function uniqueSlug(name: string, wanted: string | null, selfId?: string) {
  const taken = async (s: string) => {
    let q = db().from('products').select('id').eq('slug', s);
    if (selfId) q = q.neq('id', selfId);
    return ((unwrap(await q.limit(1)) as { id: string }[]).length > 0);
  };
  if (wanted) {
    if (wanted.length < 2) throw errors.badRequest('slug ต้องยาวอย่างน้อย 2 ตัว');
    if (await taken(wanted)) throw errors.conflict('slug_taken', 'slug นี้มีสินค้าอื่นใช้แล้ว');
    return wanted;
  }
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const rand = () => crypto.randomUUID().slice(0, 6);
  let slug = base.length >= 2 ? base : `font-${rand()}`;
  while (await taken(slug)) slug = `${base.length >= 2 ? base : 'font'}-${rand()}`;
  return slug;
}

/**
 * บันทึกสินค้าฟอนต์ + แพ็กเกจราคา ผ่านระบบสินค้าเดิม (productService.upsert → products/product.repository.ts)
 *   แพ็กเกจ = ประเภทสิทธิ์ (code = font_license_tiers.code, ส่งมอบแบบ manual ← ใบอนุญาตออกเองหลังจ่าย)
 *   สิทธิ์ที่เอาติ๊กออก = ปิดแพ็กเกจ (active=false) ไม่ลบ เพราะออเดอร์/ใบอนุญาตเก่ายังอ้างถึง
 */
async function saveFont(actor: Actor | null, body: unknown, id?: string) {
  requirePermission(actor, 'products.manage');
  const input = fontInput.parse(body);
  const cat = maybe(
    await db().from('categories').select('id').eq('id', input.category_id).eq('kind', 'font').maybeSingle(),
  ) as { id: string } | null;
  if (!cat) throw errors.badRequest('กรุณาเลือกเครือฟอนต์ (หมวดชนิดฟอนต์)');

  const tiers = await tierPrices();
  const tierOf = new Map(tiers.map((t) => [t.code, t]));
  if (!input.custom_prices) {
    // ใช้ราคากลาง: ขายทุกประเภทที่ตั้งราคากลางแล้ว ยกเว้นที่ติ๊กออก
    const off = new Set(input.off_tiers);
    input.prices = tiers
      .filter((t) => t.default_price_satang && !off.has(t.code))
      .map((t) => ({
        tier_code: t.code,
        sale_price_satang: Number(t.default_price_satang),
        original_price_satang: originalOf(t),
      }));
    if (!id && !input.prices.length)
      throw errors.badRequest('ยังไม่ได้ตั้งราคากลาง → ไปตั้งที่ ร้านฟอนต์ · ใบอนุญาต → ประเภทใบอนุญาต ก่อน (หรือติ๊ก "ตั้งราคาเอง")');
  }
  for (const p of input.prices)
    if (!tierOf.has(p.tier_code)) throw errors.badRequest(`ไม่พบประเภทสิทธิ์ ${p.tier_code} (หรือถูกปิดใช้)`);

  // ค่าเดิมของสินค้าที่ฟอร์มนี้ไม่ได้แก้ (กัน productUpsert ใส่ค่าเริ่มต้นทับ)
  const current = id
    ? (unwrap(
        await db().from('products').select('icon, is_featured, api_enabled, requires_uid, sort').eq('id', id).single(),
      ) as { icon: string | null; is_featured: boolean; api_enabled: boolean; requires_uid: boolean; sort: number })
    : null;
  const existing = id
    ? (unwrap(
        await db()
          .from('product_variants')
          .select('id, code, name, active, sale_price_satang, original_price_satang')
          .eq('product_id', id),
      ) as VariantRow[])
    : [];

  const picked = new Map(input.prices.map((p) => [p.tier_code, p]));
  const variants = [
    ...input.prices.map((p) => ({
      code: p.tier_code,
      name: tierOf.get(p.tier_code)!.name,
      sale_price_satang: p.sale_price_satang,
      original_price_satang: p.original_price_satang ?? null,
      delivery_mode: 'manual' as const,
      low_stock_threshold: 3,
      active: true,
      sort: tierOf.get(p.tier_code)!.sort,
    })),
    // แพ็กเกจของสิทธิ์ที่ไม่ได้ติ๊ก → ปิดขาย (ราคาเดิมคงไว้ เผื่อเปิดใหม่)
    ...existing
      .filter((v) => tierOf.has(v.code) && !picked.has(v.code) && v.active)
      .map((v) => ({
        code: v.code,
        name: v.name,
        sale_price_satang: v.sale_price_satang,
        original_price_satang: v.original_price_satang,
        delivery_mode: 'manual' as const,
        low_stock_threshold: 3,
        active: false,
        sort: tierOf.get(v.code)!.sort,
      })),
    // ใช้ราคากลาง + ติ๊กไม่ขายประเภทที่ยังไม่มีแพ็กเกจ → สร้างไว้แบบปิด (กัน syncTierPrices สร้างแล้วเปิดขายให้เอง)
    ...(input.custom_prices
      ? []
      : tiers
          .filter((t) => t.default_price_satang && !picked.has(t.code) && !existing.some((v) => v.code === t.code))
          .map((t) => ({
            code: t.code,
            name: t.name,
            sale_price_satang: Number(t.default_price_satang),
            original_price_satang: originalOf(t),
            delivery_mode: 'manual' as const,
            low_stock_threshold: 3,
            active: false,
            sort: t.sort,
          }))),
  ];
  if (!variants.length) {
    // แก้ฟอนต์ที่ไม่มีแพ็กเกจที่ต้องเปลี่ยน = แก้แค่ข้อมูลสินค้า
    if (!id) throw errors.badRequest('ตั้งราคาอย่างน้อย 1 ประเภทสิทธิ์');
  }

  const slug = await uniqueSlug(input.name, input.slug, id);
  const product = {
    category_id: input.category_id,
    slug,
    name: input.name,
    short_description: input.short_description,
    description: input.description,
    kind: 'font' as const,
    status: input.status,
    icon: current?.icon ?? null,
    is_featured: current?.is_featured ?? false,
    api_enabled: current?.api_enabled ?? false,
    requires_uid: current?.requires_uid ?? false,
    sort: current?.sort ?? 0,
  };
  let savedId: string;
  if (variants.length) {
    savedId = (await productService.upsert(actor, { ...product, variants }, id)).id;
  } else {
    unwrap(await db().from('products').update(product).eq('id', id!).select('id').single(), 'สินค้า');
    savedId = id!;
  }
  // แถวข้อมูลฟอนต์ (ค่าอื่นใช้ค่าเริ่มต้นจากฐานข้อมูล) + ใช้ราคากลางหรือตั้งเอง → พร้อมอัปไฟล์ต่อในหน้าเดียวกัน
  unwrap(
    await db()
      .from('font_details')
      .upsert({ product_id: savedId, custom_prices: input.custom_prices }, { onConflict: 'product_id' })
      .select('product_id'),
  );
  await invalidate('catalog:v1:*');
  return { id: savedId, slug };
}

export const fontAdmin = {
  /** หน้าสต๊อกฟอนต์: ทุกฟอนต์/ชุด ทุกสถานะ + พร้อมขายไหม ขาดอะไร (ฟอนต์มีไม่กี่ร้อยตัว คำนวณในหน่วยความจำได้) */
  async list(actor: Actor | null, query: Record<string, string | undefined>): Promise<AdminFontList> {
    requirePermission(actor, 'products.manage');
    const { q, filter, page, pageSize } = listQuery.parse(query);
    const [productsRes, tiers] = await Promise.all([
      db()
        .from('products')
        .select('id, slug, name, status, sold_count, category:categories(name)')
        .eq('kind', 'font')
        .neq('status', 'archived')
        .order('created_at', { ascending: false })
        .limit(1000),
      activeTiers(),
    ]);
    const products = unwrap(productsRes) as unknown as {
      id: string; slug: string; name: string; status: AdminFontRow['status']; sold_count: number; category: { name: string } | null;
    }[];
    const ids = products.map((p) => p.id);
    const none = Promise.resolve({ data: [], error: null });
    const [detailsRes, variantsRes, bundleRes, licRes, bundleLicRes] = await Promise.all([
      ids.length
        ? db()
            .from('font_details')
            .select('product_id, preview_path, preview_thin_path, preview_bold_path, file_path, file_size, sample_text, is_bundle')
            .in('product_id', ids)
        : none,
      ids.length ? db().from('product_variants').select('product_id, code, active, sale_price_satang').in('product_id', ids) : none,
      ids.length ? db().rpc('font_bundle_stock', { p_bundles: ids }) : none,
      ids.length ? db().from('font_licenses').select('product_id').is('bundle_id', null).in('product_id', ids).limit(50_000) : none,
      ids.length ? db().from('font_licenses').select('bundle_id').in('bundle_id', ids).limit(50_000) : none,
    ]);
    type D = PreviewPaths & { product_id: string; file_path: string | null; file_size: number | null; sample_text: string | null; is_bundle: boolean };
    const detailOf = new Map((unwrap(detailsRes) as D[]).map((d) => [d.product_id, d]));
    const tierCodes = new Set(tiers.map((t) => t.code));
    const prices = new Map<string, number[]>();
    for (const v of unwrap(variantsRes) as { product_id: string; code: string; active: boolean; sale_price_satang: number }[])
      if (v.active && tierCodes.has(v.code)) prices.set(v.product_id, [...(prices.get(v.product_id) ?? []), v.sale_price_satang]);
    const countBy = <K extends string>(rows: Record<K, string>[], key: K) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(r[key], (m.get(r[key]) ?? 0) + 1);
      return m;
    };
    // ชุดเก่าอาจอ้างถึงฟอนต์ที่ลบไปแล้วหรือกลายเป็นชุดเอง จึงนับเฉพาะฟอนต์เดี่ยวที่ยังอยู่ในร้าน
    type BundleStock = { bundle_id: string; member_count: number; missing_file: boolean };
    const stock = new Map((unwrap(bundleRes) as BundleStock[]).map((row) => [row.bundle_id, row]));
    const licCount = countBy(unwrap(licRes) as { product_id: string }[], 'product_id');
    const bundleLicCount = countBy(unwrap(bundleLicRes) as { bundle_id: string }[], 'bundle_id');

    const rows = products.map((p): AdminFontRow => {
      const d = detailOf.get(p.id);
      const isBundle = d?.is_bundle ?? false;
      const own = prices.get(p.id) ?? [];
      const missing: AdminFontMissing[] = [];
      // ชุดฟอนต์: ลูกค้าได้ไฟล์ของแต่ละฟอนต์ในชุด จึงไม่ต้องมีไฟล์ขายของตัวเอง
      const bundle = isBundle ? stock.get(p.id) : undefined;
      if (isBundle && !bundle) missing.push('bundle_fonts');
      else if (isBundle ? bundle?.missing_file : !d?.file_path) missing.push('file');
      if (!own.length) missing.push('price');
      if (p.status !== 'active') missing.push('draft');
      if (!isBundle && !d?.preview_path) missing.push('preview');
      return {
        id: p.id,
        slug: p.slug,
        name: p.name,
        status: p.status,
        family: p.category?.name ?? null,
        preview_path: d?.preview_path ?? null,
        sample_text: d?.sample_text ?? null,
        has_file: Boolean(d?.file_path),
        file_size: d?.file_size ?? null,
        weights: { thin: Boolean(d?.preview_thin_path), bold: Boolean(d?.preview_bold_path) },
        is_bundle: isBundle,
        bundle_count: bundle?.member_count ?? 0,
        priced_tiers: own.length,
        total_tiers: tiers.length,
        from_price_satang: own.length ? Math.min(...own) : null,
        sold_count: p.sold_count ?? 0,
        licenses_issued: isBundle ? (bundleLicCount.get(p.id) ?? 0) : (licCount.get(p.id) ?? 0),
        // ไม่มีไฟล์ตัวอย่างไม่ถึงกับขายไม่ได้ (หน้าร้านใช้ฟอนต์ระบบแทน) แค่เตือน
        ready: !missing.some((m) => m !== 'preview'),
        missing,
      };
    });
    const term = (q ?? '').toLowerCase();
    const searched = term
      ? rows.filter((r) => r.name.toLowerCase().includes(term) || r.slug.includes(term) || (r.family ?? '').toLowerCase().includes(term))
      : rows;
    const pass: Record<AdminFontFilter, (r: AdminFontRow) => boolean> = {
      all: () => true,
      ready: (r) => r.ready,
      not_ready: (r) => !r.ready,
      bundle: (r) => r.is_bundle,
      draft: (r) => r.status === 'draft',
    };
    const summary = Object.fromEntries(
      (Object.keys(pass) as AdminFontFilter[]).map((k) => [k, searched.filter(pass[k]).length]),
    ) as Record<AdminFontFilter, number>;
    const filtered = searched.filter(pass[filter]);
    const start = (page - 1) * pageSize;
    return { items: filtered.slice(start, start + pageSize), summary, meta: pageMeta({ page, pageSize }, filtered.length) };
  },

  /** สร้างฟอนต์ใหม่ (ข้อมูล + ราคา) → คืน id ให้หน้าเว็บพาไปอัปไฟล์ต่อ */
  async create(actor: Actor | null, body: unknown) {
    return saveFont(actor, body);
  },

  /** แก้ข้อมูล + ราคาตามสิทธิ์ของฟอนต์ */
  async update(actor: Actor | null, productId: string, body: unknown) {
    await fontProduct(productId);
    return saveFont(actor, body, productId);
  },

  /** ข้อมูลฟอนต์ของสินค้า + ราคาตามสิทธิ์ + ฟอนต์ที่เลือกใส่ชุดได้ + ใบอนุญาตล่าสุด ← หน้า /admin/fonts/[id] */
  async get(actor: Actor | null, productId: string) {
    requirePermission(actor, 'products.manage');
    await fontProduct(productId);
    const [detail, bundle, tiers, fonts, productRes, variantsRes, licensesRes] = await Promise.all([
      db().from('font_details').select('*').eq('product_id', productId).maybeSingle(),
      db().from('font_bundle_items').select('font_id').eq('bundle_id', productId).order('sort'),
      activeTiers(),
      bundleChoices(productId),
      db()
        .from('products')
        .select('id, slug, name, status, category_id, short_description, description, sold_count, images:product_images(id, storage_path, alt, sort)')
        .eq('id', productId)
        .single(),
      db()
        .from('product_variants')
        .select('id, code, name, active, sale_price_satang, original_price_satang')
        .eq('product_id', productId),
      db()
        .from('font_licenses')
        .select('id, license_no, status, tier_code, email, issued_at, download_count')
        .or(`product_id.eq.${productId},bundle_id.eq.${productId}`)
        .order('issued_at', { ascending: false })
        .limit(5),
    ]);
    const choices = new Set(fonts.map((f) => f.id));
    const variants = unwrap(variantsRes) as VariantRow[];
    const variantOf = new Map(variants.map((v) => [v.code, v]));
    const central = new Map((await tierPrices()).map((t) => [t.code, t]));
    const prices: AdminFontPrice[] = tiers.map((t) => {
      const v = variantOf.get(t.code);
      const c = central.get(t.code);
      return {
        default_price_satang: c?.default_price_satang == null ? null : Number(c.default_price_satang),
        default_original_satang: c ? originalOf(c) : null,
        tier_code: t.code,
        variant_id: v?.id ?? null,
        active: v?.active ?? false,
        sale_price_satang: v?.sale_price_satang ?? null,
        original_price_satang: v?.original_price_satang ?? null,
      };
    });
    const d = maybe(detail) as
      | (PreviewPaths & { file_path: string | null; file_name: string | null; file_size: number | null;
          file_format: string; compatible_apps: string; tags: string[]; sample_text: string | null; is_bundle: boolean; custom_prices: boolean; featured: boolean; bestseller: boolean })
      | null;
    return {
      preview_path: d?.preview_path ?? null,
      preview_thin_path: d?.preview_thin_path ?? null,
      preview_bold_path: d?.preview_bold_path ?? null,
      // ไม่ส่ง path ไฟล์ขายไปหน้าเว็บ บอกแค่ว่ามีไฟล์แล้ว
      has_file: Boolean(d?.file_path),
      file_size: d?.file_size ?? null,
      file_name: d?.file_name ?? null,
      file_format: d?.file_format ?? '.TTF',
      compatible_apps: d?.compatible_apps ?? 'Photoshop, Illustrator, Figma, Canva, Word, ฯลฯ',
      tags: d?.tags ?? [],
      sample_text: d?.sample_text ?? null,
      is_bundle: d?.is_bundle ?? false,
      custom_prices: d?.custom_prices ?? false,
      featured: d?.featured ?? false,
      bestseller: d?.bestseller ?? false,
      bundle_font_ids: (unwrap(bundle) as { font_id: string }[]).map((b) => b.font_id).filter((id) => choices.has(id)),
      tiers,
      fonts,
      product: unwrap(productRes) as unknown as {
        id: string;
        slug: string;
        name: string;
        status: 'draft' | 'active' | 'out_of_stock' | 'archived';
        category_id: string;
        short_description: string | null;
        description: string | null;
        sold_count: number;
        images: { id: string; storage_path: string; alt: string | null; sort: number }[];
      },
      prices,
      licenses: unwrap(licensesRes) as {
        id: string; license_no: string; status: string; tier_code: string; email: string; issued_at: string; download_count: number;
      }[],
    };
  },

  async save(actor: Actor | null, productId: string, body: unknown) {
    requirePermission(actor, 'products.manage');
    await fontProduct(productId);
    const { bundle_font_ids, ...details } = detailsInput.parse(body);
    const ids = details.is_bundle ? [...new Set(bundle_font_ids.map((id) => id.toLowerCase()))] : [];
    if (details.is_bundle && !ids.length)
      throw errors.badRequest('กรุณาเลือกฟอนต์ในชุดอย่างน้อย 1 ตัว');
    // ตรวจสมาชิกใต้ล็อกและบันทึกพร้อมกันในฐานข้อมูล ถ้าเขียนพลาดข้อมูลเดิมจะอยู่ครบ
    const result = unwrap(await db().rpc('save_font_details', {
      p_product: productId, p_details: details, p_members: ids,
    }));
    if (result === 'in_bundle')
      throw errors.badRequest('ฟอนต์นี้อยู่ในชุดอื่น กรุณานำออกจากชุดเดิมก่อนเปลี่ยนเป็นชุดฟอนต์');
    if (result === 'not_font') throw errors.notFound('ฟอนต์');
    if (result !== 'ok')
      throw errors.badRequest('เลือกได้เฉพาะฟอนต์เดี่ยวอื่นที่ยังอยู่ในร้าน กรุณาตรวจสอบรายการอีกครั้ง');
    await invalidate('catalog:v1:*');
    return { ok: true };
  },

  /** ขอลิงก์อัปโหลดตรงไป Storage (ไฟล์ไม่ผ่านเซิร์ฟเวอร์เว็บ) แล้วเรียก attach() เพื่อตรวจไฟล์และผูกกับสินค้า */
  async uploadUrl(actor: Actor | null, productId: string, body: unknown) {
    requirePermission(actor, 'products.manage');
    await fontProduct(productId);
    const { slot, ext } = z
      .object({ slot: slotSchema, ext: z.enum(['ttf', 'otf', 'woff', 'woff2', 'zip']) })
      .parse(body);
    if (slot === 'preview' && ext === 'zip') throw errors.badRequest('ไฟล์ตัวอย่างต้องเป็น .ttf .otf .woff หรือ .woff2');
    const path = `${productId}/${crypto.randomUUID()}.${ext}`;
    const res = await db().storage.from(isPreview(slot) ? FONT_PREVIEW_BUCKET : FONT_FILES_BUCKET).createSignedUploadUrl(path);
    if (res.error) throw res.error;
    return { path, token: res.data.token, content_type: FONT_MIME[ext as FontFileKind] };
  },

  async attach(actor: Actor | null, productId: string, body: unknown) {
    requirePermission(actor, 'products.manage');
    await fontProduct(productId);
    const { slot, path, file_name } = z
      .object({ slot: slotSchema, path: z.string().max(200), file_name: z.string().trim().max(120).nullish() })
      .parse(body);
    if (!path.startsWith(`${productId}/`) || path.includes('..')) throw errors.forbidden();
    const bucket = isPreview(slot) ? FONT_PREVIEW_BUCKET : FONT_FILES_BUCKET;
    const storage = db().storage.from(bucket);
    const { data, error } = await storage.download(path);
    if (error || !data) throw errors.badRequest('ไม่พบไฟล์ที่อัปโหลด กรุณาอัปโหลดใหม่');
    // ตรวจชนิดจากเนื้อไฟล์จริง + นามสกุลต้องตรงกับเนื้อไฟล์ (ไม่ตรง = ลบทิ้ง)
    const kind = detectFontKind(new Uint8Array(await data.slice(0, 8).arrayBuffer()));
    const allowed: FontFileKind[] = isPreview(slot) ? PREVIEW_KINDS : FILE_KINDS;
    const max = isPreview(slot) ? MAX_PREVIEW : MAX_FILE;
    if (!kind || !allowed.includes(kind) || !path.endsWith(`.${kind}`) || data.size <= 0 || data.size > max) {
      await storage.remove([path]).catch(() => undefined);
      securityLog('upload_rejected', { userId: actor?.userId, detail: `${bucket}:${kind ?? 'unknown'}:${data.size}` });
      throw errors.badRequest('ไฟล์ต้องเป็นฟอนต์จริง (.ttf .otf .woff .woff2' + (slot === 'file' ? ' หรือ .zip' : '') + ')');
    }
    const old = maybe(
      await db()
        .from('font_details')
        .select('preview_path, preview_thin_path, preview_bold_path, file_path')
        .eq('product_id', productId)
        .maybeSingle(),
    ) as (PreviewPaths & { file_path: string | null }) | null;
    // ไฟล์ตัวอย่าง: ย่ออัตโนมัติ (ย่อไม่ได้ = ใช้ไฟล์เดิม) · ไฟล์ขาย: เก็บเต็ม ถ้ายังไม่มีตัวอย่างสร้างจากไฟล์ขายให้เลย (ยกเว้น .zip)
    const bytes = new Uint8Array(await data.arrayBuffer());
    const preview =
      isPreview(slot) || (!old?.preview_path && kind !== 'zip') ? await savePreview(productId, bytes) : null;
    if (isPreview(slot) && preview) await storage.remove([path]).catch(() => undefined);
    const patch =
      isPreview(slot)
        ? { [PREVIEW_COLUMN[slot]]: preview?.path ?? path }
        : {
            file_path: path,
            file_size: data.size,
            ...(file_name ? { file_name } : {}),
            ...(preview ? { preview_path: preview.path } : {}),
          };
    unwrap(
      await db()
        .from('font_details')
        .upsert({ product_id: productId, ...patch, updated_at: new Date().toISOString() }, { onConflict: 'product_id' })
        .select('product_id'),
    );
    const previous = isPreview(slot) ? old?.[PREVIEW_COLUMN[slot]] : old?.file_path;
    if (previous && previous !== path && previous !== preview?.path) await storage.remove([previous]).catch(() => undefined);
    await invalidate('catalog:v1:*');
    // ไฟล์ขายมาแล้ว → ปิดรายการที่ลูกค้าจ่ายเงินแล้วแต่รอไฟล์อยู่
    const released = slot === 'file' ? await releasePending(productId) : 0;
    // ขนาดก่อน/หลังย่อ → หน้าแอดมินบอก "ย่อจาก X เหลือ Y" (null = ไม่ได้สร้างไฟล์ตัวอย่างรอบนี้)
    return { ok: true, released, preview: preview ? { before: preview.before, after: preview.after } : null };
  },

  /** ลบไฟล์ตัวอย่างน้ำหนักหนึ่ง (เช่น ฟอนต์ไม่มีตัวหนา) → หน้าร้านซ่อนปุ่มนั้น */
  async removePreview(actor: Actor | null, productId: string, body: unknown) {
    requirePermission(actor, 'products.manage');
    await fontProduct(productId);
    const { slot } = z.object({ slot: z.enum(['preview', 'preview_thin', 'preview_bold']) }).parse(body);
    const column = PREVIEW_COLUMN[slot];
    const old = maybe(
      await db().from('font_details').select(column).eq('product_id', productId).maybeSingle(),
    ) as Partial<PreviewPaths> | null;
    const path = old?.[column];
    if (!path) return { ok: true };
    unwrap(
      await db()
        .from('font_details')
        .update({ [column]: null, updated_at: new Date().toISOString() })
        .eq('product_id', productId)
        .select('product_id'),
    );
    await db().storage.from(FONT_PREVIEW_BUCKET).remove([path]).catch(() => undefined);
    await invalidate('catalog:v1:*');
    return { ok: true };
  },

  /** รายการใบอนุญาต (ค้นด้วยเลขใบ/อีเมล) ← /admin/fonts/licenses */
  async licenses(actor: Actor | null, query: Record<string, string | undefined>) {
    requirePermission(actor, 'orders.manage');
    const page = paginationSchema.parse(query);
    let req = db()
      .from('font_licenses')
      .select(
        'id, license_no, status, tier_code, tier_snapshot, holder_name, email, issued_at, order_id, download_count, revoke_reason, font:products!font_licenses_product_id_fkey(name, slug)',
        { count: 'exact' },
      )
      .order('issued_at', { ascending: false })
      .range(...rangeOf(page));
    const q = (query.q ?? '').trim();
    if (q) {
      // เลขใบ VZF-… หรืออีเมล (เฉพาะตัวอักษรที่ปลอดภัยต่อ filter)
      const safe = q.replace(/[^\p{L}\p{N}@._+-]/gu, '').slice(0, 80);
      if (safe) req = /^VZF-/i.test(safe) ? req.ilike('license_no', `${safe}%`) : req.ilike('email', `%${safe}%`);
    }
    const { data, error, count } = await req;
    if (error) throw error;
    return { items: data ?? [], meta: pageMeta(page, count ?? 0) };
  },

  /** เพิกถอนใบ (เช่น ขอคืนเงิน/พบการแจกไฟล์) → ลูกค้าโหลดไม่ได้ และหน้าตรวจสอบขึ้นว่าถูกเพิกถอน */
  async revoke(actor: Actor | null, id: string, body: unknown) {
    requirePermission(actor, 'orders.manage');
    if (!z.uuid().safeParse(id).success) throw errors.notFound('ใบอนุญาต');
    const { reason } = revokeInput.parse(body);
    const updated = unwrap(
      await db()
        .from('font_licenses')
        .update({ status: 'revoked', revoke_reason: reason, revoked_at: new Date().toISOString() })
        .eq('id', id)
        .neq('status', 'revoked')
        .select('id'),
    ) as { id: string }[];
    if (!updated.length) throw errors.notFound('ใบอนุญาตที่ยังใช้งานได้');
    return { ok: true };
  },
};
