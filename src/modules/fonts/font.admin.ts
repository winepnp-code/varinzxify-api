import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors, pageMeta, paginationSchema, rangeOf, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { securityLog } from '../../common/logger/security-log';
import { db } from '../../database/supabase.service';
import { invalidate } from '../../shared/cache/cache';

import { makePreview } from './font-subset';
import { detectFontKind, FILE_KINDS, FONT_MIME, type FontFileKind, PREVIEW_KINDS } from './font-file';
import { FONT_FILES_BUCKET, FONT_PREVIEW_BUCKET, activeTiers, fontService, maybe } from './font.service';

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
  compatible_apps: z.string().trim().max(200).default(''),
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

export const fontAdmin = {
  /** ข้อมูลฟอนต์ของสินค้า + ประเภทสิทธิ์ (ให้ปุ่ม "สร้างแพ็กเกจตามประเภทสิทธิ์") + ฟอนต์ที่เลือกใส่ชุดได้ */
  async get(actor: Actor | null, productId: string) {
    requirePermission(actor, 'products.manage');
    await fontProduct(productId);
    const [detail, bundle, tiers, fonts] = await Promise.all([
      db().from('font_details').select('*').eq('product_id', productId).maybeSingle(),
      db().from('font_bundle_items').select('font_id').eq('bundle_id', productId).order('sort'),
      activeTiers(),
      db().from('products').select('id, name, status').eq('kind', 'font').neq('id', productId).neq('status', 'archived').order('name').limit(500),
    ]);
    const d = maybe(detail) as
      | (PreviewPaths & { file_path: string | null; file_name: string | null; file_size: number | null;
          file_format: string; compatible_apps: string; tags: string[]; sample_text: string | null; is_bundle: boolean; featured: boolean; bestseller: boolean })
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
      featured: d?.featured ?? false,
      bestseller: d?.bestseller ?? false,
      bundle_font_ids: (unwrap(bundle) as { font_id: string }[]).map((b) => b.font_id),
      tiers,
      fonts: unwrap(fonts) as { id: string; name: string; status: string }[],
    };
  },

  async save(actor: Actor | null, productId: string, body: unknown) {
    requirePermission(actor, 'products.manage');
    await fontProduct(productId);
    const input = detailsInput.parse(body);
    const { bundle_font_ids, ...details } = input;
    unwrap(
      await db()
        .from('font_details')
        .upsert({ product_id: productId, ...details, updated_at: new Date().toISOString() }, { onConflict: 'product_id' })
        .select('product_id'),
    );
    // ฟอนต์ในชุด: แทนที่ทั้งชุด (ฟอนต์ที่เลือกต้องเป็นสินค้าฟอนต์จริง และไม่ใช่ชุด)
    unwrap(await db().from('font_bundle_items').delete().eq('bundle_id', productId).select('font_id'));
    const ids = input.is_bundle ? [...new Set(bundle_font_ids)].filter((id) => id !== productId) : [];
    if (ids.length) {
      const valid = unwrap(await db().from('products').select('id').eq('kind', 'font').in('id', ids)) as { id: string }[];
      const bundles = unwrap(
        await db().from('font_details').select('product_id').eq('is_bundle', true).in('product_id', ids),
      ) as { product_id: string }[];
      const ok = new Set(valid.map((v) => v.id));
      for (const b of bundles) ok.delete(b.product_id);
      const rows = ids.filter((id) => ok.has(id)).map((font_id, sort) => ({ bundle_id: productId, font_id, sort }));
      if (rows.length) unwrap(await db().from('font_bundle_items').insert(rows).select('font_id'));
    }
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
