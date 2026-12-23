import { z } from 'zod';

import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { env } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { cached } from '../../shared/cache/cache';
import { channelService } from '../channels/channel.service';
import { productRepository } from '../products/product.repository';
import { productService } from '../products/product.service';
import { settingsService } from '../settings/settings.service';

import { buildLicensePdf } from './license-pdf';
import type {
  FamilyColor,
  FontBanner,
  FontCard,
  FontDeal,
  FontDetail,
  FontHome,
  FontLicenseCheck,
  FontLicenseFiles,
  FontLicenseTier,
  FontUpgradeOption,
  MyFontLicense,
} from './types/font.type';

/**
 * ร้านขายฟอนต์ + ใบอนุญาต → อ่าน README.md ในโฟลเดอร์นี้
 * สินค้า/ตะกร้า/ชำระเงิน ใช้ระบบเดิมทั้งหมด (products.kind = 'font') ที่นี่ทำเฉพาะ:
 *   หน้าร้าน /fonts · ออกใบอนุญาตหลังจ่ายเงิน · คลังฟอนต์ (โหลดไฟล์/ใบรับรอง) · หน้าตรวจสอบสาธารณะ
 */
export const FONT_FILES_BUCKET = 'font-files';
export const FONT_PREVIEW_BUCKET = 'font-previews';
export const FONT_LICENSE_BUCKET = 'font-licenses';
const TTL = 60;

/** ผลแบบแถวเดียวที่ "ไม่มีแถว" เป็นคำตอบปกติ (unwrap จะโยน 404 เมื่อ data เป็น null) */
export function maybe<T>(res: { data: T | null; error: { message: string } | null }): T | null {
  if (res.error) throw Object.assign(new Error(res.error.message), { cause: res.error });
  return res.data;
}
const LINK_SECONDS = 300;

type DetailRow = {
  product_id: string;
  preview_path: string | null;
  preview_thin_path?: string | null;
  featured?: boolean;
  bestseller?: boolean;
  preview_bold_path?: string | null;
  file_path: string | null;
  file_name: string | null;
  file_format: string;
  compatible_apps: string;
  tags: string[];
  sample_text: string | null;
  is_bundle: boolean;
};
type FamilyRow = { id: string; slug: string; name: string; icon: string | null; image_path: string | null; color: FamilyColor | null };

const TIER_COLUMNS = 'code, name, emoji, audience, usage, conditions, devices, rank, recommended';

/** ประเภทสิทธิ์ที่เปิดใช้ เรียงจากสิทธิ์แคบไปกว้าง */
export async function activeTiers(): Promise<FontLicenseTier[]> {
  return unwrap(
    await db().from('font_license_tiers').select(TIER_COLUMNS).eq('active', true).order('sort').order('rank'),
  ) as FontLicenseTier[];
}

/** การ์ดฟอนต์ทั้งหมดของร้าน (ฟอนต์ร้านเดียวมีไม่กี่ร้อยตัว → ส่งทั้งหมดให้หน้าเว็บกรอง/ค้นเองได้ทันที) */
async function allCards(): Promise<{ cards: FontCard[]; families: (FamilyRow & { count: number })[] }> {
  const [productsRes, familiesRes] = await Promise.all([
    db()
      .from('products')
      .select('id, category_id, cat:categories!inner(active)')
      .eq('kind', 'font')
      .eq('status', 'active')
      .eq('cat.active', true)
      .order('sort')
      .order('created_at', { ascending: false })
      .limit(500),
    db().from('categories').select('id, slug, name, icon, image_path, color').eq('kind', 'font').eq('active', true).order('sort'),
  ]);
  const rows = unwrap(productsRes) as { id: string; category_id: string }[];
  const families = unwrap(familiesRes) as FamilyRow[];
  const ids = rows.map((r) => r.id);
  // ราคา/ส่วนลดหมวด/ยอดขาย ใช้ตัวคำนวณเดียวกับการ์ดสินค้าทั่วไป (products/product.repository.ts)
  const [items, details, bundles] = await Promise.all([
    productRepository.byIds(ids),
    ids.length
      ? db().from('font_details').select('product_id, preview_path, tags, sample_text, is_bundle, featured, bestseller').in('product_id', ids)
      : Promise.resolve({ data: [], error: null }),
    ids.length
      ? db().from('font_bundle_items').select('bundle_id').in('bundle_id', ids)
      : Promise.resolve({ data: [], error: null }),
  ]);
  const detailOf = new Map((unwrap(details) as DetailRow[]).map((d) => [d.product_id, d]));
  const bundleCount = new Map<string, number>();
  for (const b of unwrap(bundles) as { bundle_id: string }[])
    bundleCount.set(b.bundle_id, (bundleCount.get(b.bundle_id) ?? 0) + 1);
  const familyOf = new Map(families.map((f) => [f.id, f]));
  const categoryOf = new Map(rows.map((r) => [r.id, r.category_id]));

  const cards = items.map((p): FontCard => {
    const d = detailOf.get(p.id);
    const fam = familyOf.get(categoryOf.get(p.id) ?? '');
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      family: fam ? { slug: fam.slug, name: fam.name, color: fam.color } : null,
      preview_path: d?.preview_path ?? null,
      sample_text: d?.sample_text ?? null,
      tags: d?.tags ?? [],
      is_bundle: d?.is_bundle ?? false,
      bundle_count: bundleCount.get(p.id) ?? 0,
      from_price_satang: p.from_price_satang,
      original_price_satang: p.original_price_satang,
      sold_count: p.sold_count,
      featured: d?.featured ?? false,
      bestseller: d?.bestseller ?? false,
      rating_avg: p.rating_avg,
      rating_count: p.rating_count,
      created_at: p.created_at,
    };
  });
  const counts = new Map<string, number>();
  for (const c of cards) if (c.family) counts.set(c.family.slug, (counts.get(c.family.slug) ?? 0) + 1);
  return { cards, families: families.map((f) => ({ ...f, count: counts.get(f.slug) ?? 0 })) };
}

const loadCards = () => cached('catalog:v1:fonts:cards', TTL, allCards);

/** โปรร้านฟอนต์ที่เปิดอยู่ตอนนี้ (ตาราง font_deals) · แคช 60 วิ แอดมินแก้แล้วล้างแคช catalog:v1:* */
async function activeDeals(): Promise<FontDeal[]> {
  const now = new Date().toISOString();
  const rows = unwrap(
    await db()
      .from('font_deals')
      .select('id, title, description, qty, tier_code, deal_price_satang, discount_percent, ends_at, tier:font_license_tiers(name)')
      .eq('active', true)
      .or(`starts_at.is.null,starts_at.lte.${now}`)
      .or(`ends_at.is.null,ends_at.gt.${now}`)
      .order('sort')
      .order('qty'),
  ) as unknown as (Omit<FontDeal, 'tier_name'> & { tier: { name: string } | null })[];
  return rows.map(({ tier, ...d }) => ({ ...d, tier_name: tier?.name ?? d.tier_code }));
}
const loadDeals = () => cached('catalog:v1:fonts:deals', TTL, activeDeals);
/** เวลาจบ Flash Sale ที่แอดมินตั้ง (ตาราง promotions kind=flash_sale) ตัวเดียวกับหน้าแรก ← products/product.repository.ts */
const loadFlashSaleEnd = () => cached('catalog:v1:fonts:flash-sale', TTL, () => productRepository.flashSaleEndsAt());

type BannerRow = {
  id: string;
  title: string;
  subtitle: string | null;
  image_path: string | null;
  product_slug: string;
  tier_code: string | null;
  badge: string | null;
  button_label: string | null;
  color: FamilyColor;
  ends_at: string | null;
};
type VariantRow = { product_id: string; code: string; sale_price_satang: number; original_price_satang: number | null };

/**
 * แบนเนอร์โปรที่เปิดอยู่ (ตาราง font_banners) + ราคาจากแพ็กเกจจริง ← หน้า /fonts (font-banner.tsx)
 *   สิทธิ์: ตามที่แอดมินเลือก → สิทธิ์ที่ร้านแนะนำ → สิทธิ์ที่ถูกสุดของสินค้านั้น
 *   ราคาเต็ม: ชุดฟอนต์ = ผลรวมราคาฟอนต์ในชุด (สิทธิ์เดียวกัน) · ฟอนต์เดี่ยว = ราคาเต็มของแพ็กเกจ
 *   สินค้าไม่เจอ/ปิดขาย/ไม่มีแพ็กเกจ = ข้ามแบนเนอร์นั้น
 */
async function activeBanners(cards: FontCard[], tiers: FontLicenseTier[]): Promise<FontBanner[]> {
  const now = new Date().toISOString();
  const rows = unwrap(
    await db()
      .from('font_banners')
      .select('id, title, subtitle, image_path, product_slug, tier_code, badge, button_label, color, ends_at')
      .eq('active', true)
      .or(`starts_at.is.null,starts_at.lte.${now}`)
      .or(`ends_at.is.null,ends_at.gt.${now}`)
      .order('sort')
      .order('created_at', { ascending: false })
      .limit(10),
  ) as BannerRow[];
  const bySlug = new Map(cards.map((c) => [c.slug, c]));
  const shown = rows.filter((r) => bySlug.has(r.product_slug));
  if (!shown.length) return [];

  // ฟอนต์ในชุด (เพื่อคิดราคาเต็มของชุด + ใช้ไฟล์ตัวอย่างตัวแรกแสดงหัวข้อ)
  const productIds = shown.map((r) => bySlug.get(r.product_slug)!.id);
  const members = unwrap(
    await db().from('font_bundle_items').select('bundle_id, font_id, sort').in('bundle_id', productIds).order('sort'),
  ) as { bundle_id: string; font_id: string }[];
  const membersOf = new Map<string, string[]>();
  for (const m of members) membersOf.set(m.bundle_id, [...(membersOf.get(m.bundle_id) ?? []), m.font_id]);
  const allIds = [...new Set([...productIds, ...members.map((m) => m.font_id)])];
  const variants = unwrap(
    await db()
      .from('product_variants')
      .select('product_id, code, sale_price_satang, original_price_satang')
      .in('product_id', allIds)
      .eq('active', true),
  ) as VariantRow[];
  const priceOf = (productId: string, code: string) =>
    variants.find((v) => v.product_id === productId && v.code === code) ?? null;
  const tierOf = new Map(tiers.map((t) => [t.code, t]));
  const byId = new Map(cards.map((c) => [c.id, c]));

  const out: FontBanner[] = [];
  for (const r of shown) {
    const card = bySlug.get(r.product_slug)!;
    const own = variants.filter((v) => v.product_id === card.id && tierOf.has(v.code));
    const recommended = own.find((v) => tierOf.get(v.code)?.recommended);
    const cheapest = [...own].sort((a, b) => a.sale_price_satang - b.sale_price_satang)[0];
    // แบนเนอร์ระบุสิทธิ์ไว้ชัดเจน ต้องไม่โฆษณาสิทธิ์ที่ปิดหรือเอาราคาสิทธิ์อื่นมาแทน
    const v = r.tier_code ? own.find((item) => item.code === r.tier_code) : recommended ?? cheapest;
    if (!v) continue;
    const inside = membersOf.get(card.id) ?? [];
    let original = v.original_price_satang;
    if (card.is_bundle && inside.length) {
      // ราคาเต็ม = ซื้อแยกทีละตัว (ฟอนต์ที่ไม่มีสิทธิ์นี้ไม่นับ)
      const sum = inside.reduce((s, id) => s + (priceOf(id, v.code)?.sale_price_satang ?? 0), 0);
      if (sum > 0) original = sum;
    }
    const price = v.sale_price_satang;
    if (original !== null && original <= price) original = null;
    const firstPreview = inside.map((id) => byId.get(id)?.preview_path).find(Boolean) ?? null;
    out.push({
      id: r.id,
      title: r.title,
      subtitle: r.subtitle,
      image_path: r.image_path,
      badge: r.badge,
      button_label: r.button_label,
      color: r.color,
      ends_at: r.ends_at,
      font: { slug: card.slug, name: card.name, is_bundle: card.is_bundle, bundle_count: card.bundle_count },
      preview_path: card.preview_path ?? firstPreview,
      tier_name: tierOf.get(v.code)?.name ?? null,
      price_satang: price,
      original_satang: original,
      saving_satang: original !== null ? original - price : 0,
    });
  }
  return out;
}

/** ชื่อบนใบรับรอง: ชื่อที่ลูกค้าตั้ง → ชื่อโปรไฟล์ → อีเมลแบบปิดบางส่วน */
function maskEmail(email: string) {
  const [name = '', domain = ''] = email.split('@');
  return `${name.slice(0, 2)}${'*'.repeat(Math.max(2, name.length - 2))}@${domain}`;
}

const holderSchema = z.object({ holder_name: z.string().trim().min(2).max(120) });

type LicenseRow = {
  id: string;
  license_no: string;
  status: MyFontLicense['status'];
  tier_code: string;
  tier_snapshot: MyFontLicense['tier'] & { name: string };
  holder_name: string | null;
  holder_locked_at: string | null;
  issued_at: string;
  order_id: string;
  user_id: string | null;
  email: string;
  download_count: number;
  revoke_reason: string | null;
  revoked_at: string | null;
  verify_token: string;
  pdf_path: string | null;
  product_id: string;
  bundle_id: string | null;
  upgraded_to: string | null;
  font: { id: string; slug: string; name: string } | null;
  bundle: { slug: string; name: string } | null;
};
const LICENSE_COLUMNS = `id, license_no, status, tier_code, tier_snapshot, holder_name, holder_locked_at, issued_at, order_id, user_id,
  email, download_count, revoke_reason, revoked_at, verify_token, pdf_path, product_id, bundle_id, upgraded_to,
  font:products!font_licenses_product_id_fkey(id, slug, name), bundle:products!font_licenses_bundle_id_fkey(slug, name)`;

/** ใบของผู้ใช้คนนี้เท่านั้น (ของคนอื่น = 404 ไม่บอกว่ามีอยู่) */
async function ownLicense(userId: string, id: string): Promise<LicenseRow> {
  if (!z.uuid().safeParse(id).success) throw errors.notFound('ใบอนุญาต');
  const row = unwrap(
    await db().from('font_licenses').select(LICENSE_COLUMNS).eq('id', id).eq('user_id', userId).maybeSingle(),
  ) as unknown as LicenseRow | null;
  if (!row) throw errors.notFound('ใบอนุญาต');
  return row;
}

async function holderNameOf(row: Pick<LicenseRow, 'holder_name' | 'user_id' | 'email'>) {
  if (row.holder_name) return row.holder_name;
  if (row.user_id) {
    const { data } = await db().from('profiles').select('display_name').eq('id', row.user_id).maybeSingle();
    const name = (data as { display_name: string | null } | null)?.display_name;
    // ชื่อโปรไฟล์ค่าเริ่มต้น = ส่วนหน้าของอีเมล → ห้ามโชว์ตรงๆ บนหน้าตรวจสอบสาธารณะ (ใช้แบบปิดบังแทน)
    const local = row.email?.split('@')[0]?.toLowerCase();
    if (name && name.trim().toLowerCase() !== local) return name;
  }
  return maskEmail(row.email);
}

/**
 * ใบอนุญาตที่ซื้อแบบไม่เข้าระบบ (ออเดอร์ guest) → ผูกให้บัญชีที่ใช้อีเมลเดียวกัน
 * เฉพาะบัญชีที่ยืนยันอีเมลแล้วเท่านั้น (กันคนสมัครด้วยอีเมลคนอื่นมาเอาไฟล์ไป)
 */
async function claimGuestLicenses(a: Actor) {
  const email = a.email?.trim().toLowerCase();
  if (!email) return;
  const guest = unwrap(
    await db().from('font_licenses').select('id').is('user_id', null).eq('email', email).limit(200),
  ) as { id: string }[];
  if (!guest.length) return;
  const { data } = await db().auth.admin.getUserById(a.userId);
  if (!data.user?.email_confirmed_at || data.user.email?.toLowerCase() !== email) return;
  await db()
    .from('font_licenses')
    .update({ user_id: a.userId })
    .in('id', guest.map((g) => g.id))
    .is('user_id', null);
}

export const verifyUrl = (token: string) => `${env().SITE_URL}/fonts/verify/${token}`;

/** ลิงก์ไฟล์ฟอนต์ของใบ (ตรวจสถานะใบก่อน) ← download() / files() */
async function fontLink(row: LicenseRow) {
  if (row.status === 'revoked') throw new AppError(403, 'license_revoked', 'ใบอนุญาตนี้ถูกเพิกถอนแล้ว');
  if (row.status === 'upgraded')
    throw errors.unprocessable('license_upgraded', 'ใบนี้อัปเกรดแล้ว กรุณาโหลดจากใบอนุญาตใบใหม่');
  const d = maybe(
    await db().from('font_details').select('file_path, file_name').eq('product_id', row.product_id).maybeSingle(),
  ) as Pick<DetailRow, 'file_path' | 'file_name'> | null;
  if (!d?.file_path) throw errors.unprocessable('font_file_pending', 'ร้านกำลังเตรียมไฟล์ฟอนต์ จะแจ้งเตือนเมื่อพร้อม');
  const ext = d.file_path.split('.').pop();
  const filename = d.file_name || `${row.font?.slug ?? 'font'}.${ext}`;
  const res = await db().storage.from(FONT_FILES_BUCKET).createSignedUrl(d.file_path, LINK_SECONDS, { download: filename });
  if (res.error) throw res.error;
  return { url: res.data.signedUrl, filename };
}

/** นับจำนวนครั้งที่โหลด (แอดมินดูการใช้งานผิดปกติ) */
async function countDownload(row: LicenseRow) {
  await db()
    .from('font_licenses')
    .update({ download_count: row.download_count + 1, last_download_at: new Date().toISOString() })
    .eq('id', row.id);
}

export const fontService = {
  /** หน้า /fonts: เครือ แท็ก การ์ดฟอนต์ทั้งหมด และประเภทสิทธิ์ (ช่องทางปิด = 403) */
  async home(): Promise<FontHome> {
    await channelService.assertOn('fonts');
    const [{ cards, families }, tiers, deals, flashSaleEnd] = await Promise.all([
      loadCards(),
      cached('catalog:v1:fonts:tiers', TTL, activeTiers),
      loadDeals(),
      loadFlashSaleEnd(),
    ]);
    // แบนเนอร์โปรใช้การ์ด/สิทธิ์ชุดเดียวกัน → แคชแยก (แอดมินแก้แล้วล้าง catalog:v1:*)
    const banners = await cached('catalog:v1:fonts:banners', TTL, () => activeBanners(cards, tiers));
    const tagCount = new Map<string, number>();
    for (const c of cards) for (const t of c.tags) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
    const tags = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
    return {
      families: families.map(({ id: _id, ...f }) => f),
      tags,
      fonts: cards,
      tiers,
      deals: deals.filter((deal) => tiers.some((tier) => tier.code === deal.tier_code)),
      flash_sale_ends_at: flashSaleEnd,
      banners,
    };
  },

  /** หน้า /fonts/[slug]: ข้อมูลสินค้า + ไฟล์ตัวอย่าง + ใบอนุญาตที่ขาย + ฟอนต์ในเครือ/ในชุด */
  async detail(slug: string): Promise<FontDetail> {
    await channelService.assertOn('fonts');
    const product = await productService.getBySlug(slug);
    if (product.kind !== 'font') throw errors.notFound('ฟอนต์');
    const [detailRes, tiers, { cards }, bundleRes, inRes, deals, flashSaleEnd] = await Promise.all([
      db()
        .from('font_details')
        .select('product_id, preview_path, preview_thin_path, preview_bold_path, file_format, compatible_apps, tags, sample_text, is_bundle')
        .eq('product_id', product.id)
        .maybeSingle(),
      cached('catalog:v1:fonts:tiers', TTL, activeTiers),
      loadCards(),
      db().from('font_bundle_items').select('font_id, sort').eq('bundle_id', product.id).order('sort'),
      db().from('font_bundle_items').select('bundle_id').eq('font_id', product.id),
      loadDeals(),
      loadFlashSaleEnd(),
    ]);
    const d = maybe(detailRes) as DetailRow | null;
    const byId = new Map(cards.map((c) => [c.id, c]));
    const me = byId.get(product.id);
    const tierOf = new Map(tiers.map((t) => [t.code, t]));
    const licenses = product.variants
      .filter((v) => tierOf.has(v.code))
      .map((v) => ({
        variant_id: v.id,
        tier: tierOf.get(v.code)!,
        sale_price_satang: v.sale_price_satang,
        original_price_satang: v.original_price_satang,
      }))
      .sort((a, b) => a.tier.rank - b.tier.rank);
    // issue_font_licenses จับคู่ด้วย code แม้ปิดประเภทสิทธิ์แล้ว จึงห้ามนำสิทธิ์ที่ปิดมาขายแบบส่งอีเมล
    const manual = product.variants.filter((v) => v.delivery_mode === 'manual');
    let emailVariantIds: string[] = [];
    if (!licenses.length && manual.length) {
      const allTiers = unwrap(await db().from('font_license_tiers').select('code')) as { code: string }[];
      const tierCodes = new Set(allTiers.map((t) => t.code));
      emailVariantIds = manual.filter((v) => !tierCodes.has(v.code)).map((v) => v.id);
    }
    const pick = (ids: string[]) => ids.map((id) => byId.get(id)).filter((c): c is FontCard => Boolean(c));
    return {
      product,
      family: me?.family ?? null,
      preview_path: d?.preview_path ?? null,
      // ไฟล์ตัวอย่างน้ำหนักอื่น (ไม่มี = หน้าร้านไม่แสดงปุ่มบาง/หนา)
      preview_weights: { thin: d?.preview_thin_path ?? null, bold: d?.preview_bold_path ?? null },
      sample_text: d?.sample_text ?? null,
      file_format: d?.file_format ?? '.TTF',
      compatible_apps: d?.compatible_apps ?? 'Photoshop, Illustrator, Figma, Canva, Word, ฯลฯ',
      tags: d?.tags ?? [],
      is_bundle: d?.is_bundle ?? false,
      licenses,
      email_variant_ids: emailVariantIds,
      bundle_fonts: pick((unwrap(bundleRes) as { font_id: string }[]).map((b) => b.font_id)),
      in_bundles: pick((unwrap(inRes) as { bundle_id: string }[]).map((b) => b.bundle_id)),
      family_fonts: me?.family
        ? cards.filter((c) => c.id !== product.id && !c.is_bundle && c.family?.slug === me.family?.slug).slice(0, 12)
        : [],
      // โปรใช้กับฟอนต์เดี่ยวที่มีแพ็กเกจประเภทสิทธิ์ตรงกับโปร (font_deal_discount ในฐานข้อมูลใช้เงื่อนไขเดียวกัน)
      deals: d?.is_bundle ? [] : deals.filter((x) => licenses.some((l) => l.tier.code === x.tier_code)),
      flash_sale_ends_at: flashSaleEnd,
    };
  },

  /** ออกใบอนุญาตหลังเงินเข้า (เรียกซ้ำได้) ← orders/order.fulfillment.ts afterOrderPaid · migration issue_font_licenses */
  async issueForOrder(orderId: string): Promise<number> {
    const issued = unwrap(await db().rpc('issue_font_licenses', { p_order: orderId })) as number;
    if (issued) {
      logger.info('font_license.issued', { orderId, issued });
      await this.preparePdfs(orderId);
    }
    return issued;
  },

  /**
   * สร้างใบอนุญาต PDF ของออเดอร์ไว้ล่วงหน้า → ลูกค้ากดโหลดแล้วได้ไฟล์ทันที ทุกครั้งที่ซื้อ
   * ทำแบบ best effort: พังก็ข้าม (ensurePdf จะสร้างให้ตอนลูกค้ากดโหลดอยู่ดี)
   */
  async preparePdfs(orderId: string) {
    const { data } = await db()
      .from('font_licenses')
      .select(LICENSE_COLUMNS)
      .eq('order_id', orderId)
      .is('pdf_path', null)
      .neq('status', 'revoked')
      .limit(50);
    for (const row of (data ?? []) as unknown as LicenseRow[])
      await this.ensurePdf(row).catch((err: unknown) =>
        logger.warn('font_license.pdf_failed', { licenseId: row.id, err: String(err) }),
      );
  },

  /** คลังฟอนต์ /account/fonts · เก็บตกออเดอร์ที่จ่ายแล้วแต่ยังไม่ได้ออกใบ (เช่น webhook ล้มกลางทาง) */
  async mine(actor: Actor | null): Promise<MyFontLicense[]> {
    const a = requireActor(actor);
    const pending = unwrap(
      await db()
        .from('orders')
        .select('id')
        .eq('user_id', a.userId)
        .not('paid_at', 'is', null)
        .in('status', ['paid', 'processing'])
        .limit(20),
    ) as { id: string }[];
    for (const o of pending) await this.issueForOrder(o.id).catch(() => 0);
    await claimGuestLicenses(a);

    const rows = unwrap(
      await db()
        .from('font_licenses')
        .select(LICENSE_COLUMNS)
        .eq('user_id', a.userId)
        .order('issued_at', { ascending: false })
        .limit(300),
    ) as unknown as LicenseRow[];
    const ids = [...new Set(rows.map((r) => r.product_id))];
    const details = ids.length
      ? (unwrap(await db().from('font_details').select('product_id, preview_path, file_path').in('product_id', ids)) as DetailRow[])
      : [];
    const detailOf = new Map(details.map((d) => [d.product_id, d]));
    const numberOf = new Map(rows.map((r) => [r.id, r.license_no]));
    return rows.map((r) => ({
      id: r.id,
      license_no: r.license_no,
      status: r.status,
      tier_code: r.tier_code,
      tier: r.tier_snapshot,
      holder_name: r.holder_name,
      holder_locked: Boolean(r.holder_locked_at),
      issued_at: r.issued_at,
      order_id: r.order_id,
      download_count: r.download_count,
      revoke_reason: r.revoke_reason,
      verify_token: r.verify_token,
      font: {
        id: r.product_id,
        slug: r.font?.slug ?? '',
        name: r.font?.name ?? 'ฟอนต์',
        preview_path: detailOf.get(r.product_id)?.preview_path ?? null,
        has_file: Boolean(detailOf.get(r.product_id)?.file_path),
      },
      bundle: r.bundle,
      upgraded_to_no: r.upgraded_to ? (numberOf.get(r.upgraded_to) ?? null) : null,
    }));
  },

  /**
   * ประเภทสิทธิ์ที่อัปเกรดได้ของใบนี้ (สูงกว่าเดิม + ฟอนต์นี้มีแพ็กเกจขาย) พร้อมราคาส่วนต่าง
   * ← คลังฟอนต์ปุ่ม อัปเกรดสิทธิ์ → ใส่ตะกร้า POST /cart { variant_id, upgrade_license_id }
   */
  async upgradeOptions(actor: Actor | null, id: string): Promise<FontUpgradeOption[]> {
    const a = requireActor(actor);
    const row = await ownLicense(a.userId, id);
    if (row.status !== 'active') return [];
    const [variants, tiers] = await Promise.all([
      db().from('product_variants').select('id, code').eq('product_id', row.product_id).eq('active', true),
      activeTiers(),
    ]);
    const tierOf = new Map(tiers.map((t) => [t.code, t]));
    const out: FontUpgradeOption[] = [];
    for (const v of unwrap(variants) as { id: string; code: string }[]) {
      const tier = tierOf.get(v.code);
      if (!tier || tier.rank <= (row.tier_snapshot.rank ?? 0)) continue;
      // ราคาเดียวกับที่ place_order จะคิด (ใบ/แพ็กเกจใช้ไม่ได้ = ข้าม)
      const price = await db().rpc('font_upgrade_price', { p_license: row.id, p_variant: v.id, p_user: a.userId });
      if (price.error || typeof price.data !== 'number') continue;
      out.push({ variant_id: v.id, tier, upgrade_satang: price.data });
    }
    return out.sort((x, y) => x.tier.rank - y.tier.rank);
  },

  /** ตั้งชื่อบุคคล/บริษัทบนใบรับรอง ได้ครั้งเดียว (กันโอนสิทธิ์ให้คนอื่นด้วยการแก้ชื่อ) */
  async setHolder(actor: Actor | null, id: string, body: unknown) {
    const a = requireActor(actor);
    const { holder_name } = holderSchema.parse(body);
    const row = await ownLicense(a.userId, id);
    if (row.holder_locked_at) throw errors.conflict('holder_locked', 'ตั้งชื่อผู้ถือสิทธิ์ไปแล้ว ติดต่อร้านหากต้องการแก้ไข');
    if (row.status === 'revoked') throw errors.unprocessable('license_revoked', 'ใบอนุญาตนี้ถูกเพิกถอนแล้ว');
    const updated = unwrap(
      await db()
        .from('font_licenses')
        .update({ holder_name, holder_locked_at: new Date().toISOString(), pdf_path: null })
        .eq('id', row.id)
        .is('holder_locked_at', null) // กันกดพร้อมกัน 2 ครั้ง
        .select('id'),
    ) as { id: string }[];
    if (!updated.length) throw errors.conflict('holder_locked', 'ตั้งชื่อผู้ถือสิทธิ์ไปแล้ว');
    if (row.pdf_path) await db().storage.from(FONT_LICENSE_BUCKET).remove([row.pdf_path]).catch(() => undefined);
    return { ok: true };
  },

  /** ลิงก์โหลดไฟล์ฟอนต์ 5 นาที (ใบที่ยังใช้ได้เท่านั้น) · นับจำนวนครั้งไว้ให้แอดมินดูการใช้งานผิดปกติ */
  async download(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    const row = await ownLicense(a.userId, id);
    const font = await fontLink(row);
    await countDownload(row);
    return { ...font, expires_in: LINK_SECONDS };
  },

  /** ใบรับรอง PDF (สร้างครั้งแรกแล้วเก็บไว้ใน bucket ส่วนตัว) → ลิงก์ 5 นาที */
  async certificate(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    const row = await ownLicense(a.userId, id);
    if (row.status === 'revoked') throw errors.unprocessable('license_revoked', 'ใบอนุญาตนี้ถูกเพิกถอนแล้ว');
    return { ...(await this.pdfLink(row)), expires_in: LINK_SECONDS };
  },

  /**
   * ไฟล์ฟอนต์ + ใบอนุญาต PDF ในครั้งเดียว ← ปุ่ม "ดาวน์โหลดฟอนต์ + ใบอนุญาต" (components/features/fonts/my-fonts.tsx)
   * เงื่อนไขเดียวกับ download() (เพิกถอน = 403 · อัปเกรดแล้ว = 422 · ยังไม่มีไฟล์ = 422) · นับดาวน์โหลด 1 ครั้ง
   */
  async files(actor: Actor | null, id: string): Promise<FontLicenseFiles> {
    const a = requireActor(actor);
    const row = await ownLicense(a.userId, id);
    const font = await fontLink(row);
    const certificate = await this.pdfLink(row);
    await countDownload(row);
    return { font, certificate, expires_in: LINK_SECONDS };
  },

  async pdfLink(row: LicenseRow) {
    const path = await this.ensurePdf(row);
    const filename = `${row.license_no}.pdf`;
    const res = await db().storage.from(FONT_LICENSE_BUCKET).createSignedUrl(path, LINK_SECONDS, { download: filename });
    if (res.error) throw res.error;
    return { url: res.data.signedUrl, filename };
  },

  async ensurePdf(row: LicenseRow): Promise<string> {
    if (row.pdf_path) return row.pdf_path;
    const settings = await settingsService.getPublic();
    const bytes = await buildLicensePdf({
      license_no: row.license_no,
      issued_at: row.issued_at,
      holder_name: await holderNameOf(row),
      font_name: row.font?.name ?? 'ฟอนต์',
      bundle_name: row.bundle?.name ?? null,
      tier: row.tier_snapshot,
      store_name: settings.store?.name ?? 'varinzxify',
      verify_url: verifyUrl(row.verify_token),
    });
    const path = `${row.user_id ?? 'guest'}/${row.id}.pdf`;
    const up = await db().storage.from(FONT_LICENSE_BUCKET).upload(path, bytes, { contentType: 'application/pdf', upsert: true });
    if (up.error) throw new Error(`บันทึกใบรับรอง PDF ไม่สำเร็จ: ${up.error.message}`);
    await db().from('font_licenses').update({ pdf_path: path }).eq('id', row.id);
    return path;
  },

  /** หน้าตรวจสอบสาธารณะ: ด้วยรหัสใน QR หรือเลขใบอนุญาต (ไม่ส่งอีเมล/เลขออเดอร์ออกไป) */
  async verify(input: { token?: string; no?: string }): Promise<FontLicenseCheck> {
    const token = input.token && /^[0-9a-f]{64}$/.test(input.token) ? input.token : null;
    const no = input.no?.trim().toUpperCase();
    const licenseNo = no && /^VZF-\d{4}-\d{6,}$/.test(no) ? no : null;
    if (!token && !licenseNo) throw errors.notFound('ใบอนุญาต');
    let req = db().from('font_licenses').select(LICENSE_COLUMNS);
    req = token ? req.eq('verify_token', token) : req.eq('license_no', licenseNo!);
    const row = unwrap(await req.maybeSingle()) as unknown as LicenseRow | null;
    if (!row) throw errors.notFound('ใบอนุญาต');
    let upgradedTo: string | null = null;
    if (row.upgraded_to) {
      const { data } = await db().from('font_licenses').select('license_no').eq('id', row.upgraded_to).maybeSingle();
      upgradedTo = (data as { license_no: string } | null)?.license_no ?? null;
    }
    return {
      license_no: row.license_no,
      status: row.status,
      font_name: row.font?.name ?? 'ฟอนต์',
      tier_name: row.tier_snapshot.name,
      holder_name: await holderNameOf(row),
      issued_at: row.issued_at,
      revoked_at: row.revoked_at,
      upgraded_to: upgradedTo,
    };
  },
};
