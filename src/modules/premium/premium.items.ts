import { z } from 'zod';

import { requirePermission, type Actor } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret } from '../../shared/security/services/crypto.service';
import { premiumUnitPayload } from './dtos/premium.dto';

/**
 * ตารางสต๊อกรายชิ้นของแพ็กเกจ (หน้าเว็บ: stock-table.tsx ใน /admin/products/[id]/stock)
 *   list = 1 จอ 1 แถว เรียงตามลำดับที่จะขายจริง · withdraw = ดึงออกไปใช้เองแล้วเลิกขาย · clear = ลบที่ยังไม่ขายทั้งหมด
 * ลบ/ดึงออก = เปลี่ยนสถานะเป็น void (ข้อมูลยังอยู่ ดูย้อนหลังได้) · ชิ้นที่ลูกค้าซื้อหรือกำลังซื้อไม่ถูกแตะ
 */
const PAGE = 1000; // Supabase คืนครั้งละไม่เกิน 1,000 แถว
const CHUNK = 100; // จำนวน id ต่อคำขอ (กัน URL ยาวเกิน)
const UNSOLD = ['available', 'draft', 'paused', 'expired'];

const variantId = z.uuid();
const listQuery = z.object({
  variant: variantId,
  q: z.string().trim().max(120).default(''),
  status: z.enum(['draft', 'available', 'reserved', 'delivered', 'paused', 'expired', 'review', 'void']).optional(),
  /** sale = ลำดับที่จะขาย · new = ลงล่าสุดก่อน */
  sort: z.enum(['sale', 'new']).default('sale'),
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(50).default(10),
});
const withdrawInput = z.object({ count: z.number().int().min(1).max(500) });

type Row = {
  id: string;
  set_id: string;
  slot: number | null;
  status: string;
  created_at: string;
  delivered_at: string | null;
  missing_fields: string[] | null;
  set: { status: string; expires_at: string | null; created_at: string; form_no: number };
};
type Pack = { name: string; duration_days: number | null; product: { name: string } | null };

/** รหัสอ้างอิงสั้นของชิ้น (10 ตัวแรกของ inventory.id) */
const refOf = (id: string) => id.replace(/-/g, '').slice(0, 10);

async function pack(id: string) {
  return unwrap(
    await db().from('product_variants').select('name, duration_days, product:products(name)').eq('id', id).maybeSingle(),
    'แพ็กเกจ',
  ) as unknown as Pack;
}

/** ทุกชิ้นของแพ็กเกจ เรียงแบบเดียวกับที่ buy_now หยิบขาย: ชุดหมดอายุก่อน → ชุดที่ลงก่อน → เลขจอ */
async function rowsInSaleOrder(variant: string, durationDays: number | null) {
  const rows: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const part = unwrap(
      await db()
        .from('inventory')
        .select('id, set_id, slot, status, created_at, delivered_at, missing_fields, set:stock_sets(status, expires_at, created_at, form_no)')
        .eq('variant_id', variant)
        .not('set_id', 'is', null)
        .order('id')
        .range(from, from + PAGE - 1),
    ) as unknown as Row[];
    // ชุดถูกพักทั้งชุด = จอในชุดยังไม่ขาย จึงแสดงเป็น «พักขาย» ให้ตรงกับที่ร้านขายจริง
    rows.push(...part.map((r) => (r.status === 'available' && r.set.status === 'paused' ? { ...r, status: 'paused' } : r)));
    if (part.length < PAGE) break;
  }
  // หมดอายุก่อนครบจำนวนวันที่ขาย = ระบบไม่หยิบไปขาย ถึงสถานะจะว่าง
  const until = Date.now() + (durationDays ?? 0) * 86_400_000;
  const time = (v: string | null) => (v ? Date.parse(v) : Infinity);
  const sellable = (r: Row) => r.status === 'available' && time(r.set.expires_at) >= until;
  const rank = (r: Row) =>
    sellable(r) ? 0 : 1 + ['available', 'draft', 'paused', 'reserved', 'review', 'expired', 'delivered', 'void'].indexOf(r.status);
  const by = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
  rows.sort(
    (a, b) =>
      by(rank(a), rank(b)) ||
      (a.status === 'delivered' ? by(time(b.delivered_at), time(a.delivered_at)) : 0) ||
      by(time(a.set.expires_at), time(b.set.expires_at)) ||
      by(time(a.set.created_at), time(b.set.created_at)) ||
      by(a.slot ?? 99, b.slot ?? 99),
  );
  return { rows, sellable };
}

/** ข้อความเต็มของแต่ละชิ้น (ถอดรหัส) — ห้ามเขียนลง log */
async function textOf(ids: string[], p: Pack) {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = unwrap(
      await db().from('inventory').select('id, secret_ciphertext').in('id', ids.slice(i, i + CHUNK)),
    ) as { id: string; secret_ciphertext: string }[];
    for (const r of part) {
      const payload = premiumUnitPayload.parse(JSON.parse(decryptSecret(r.secret_ciphertext, requireEnv('INVENTORY_ENCRYPTION_KEY'))));
      out.set(r.id, `App: ${p.product?.name ?? ''} · ${p.name}\n${payload.text}`);
    }
  }
  return out;
}

async function logEvents(units: { id: string; set_id: string }[], note: string, actorId: string) {
  if (units.length)
    unwrap(
      await db()
        .from('inventory_events')
        .insert(units.map((u) => ({ inventory_id: u.id, set_id: u.set_id, kind: 'voided', note, actor_id: actorId })))
        .select('id'),
    );
}

export const premiumItems = {
  /** GET /admin/premium/stock-items?variant=&q=&status=&sort=&page=&size= · ไม่กรองสถานะ = ซ่อนที่ลบ/ดึงออกแล้ว */
  async list(actor: Actor | null, input: Record<string, string | undefined>) {
    const a = requirePermission(actor, 'inventory.manage');
    const q = listQuery.parse(input);
    const p = await pack(q.variant);
    const { rows, sellable } = await rowsInSaleOrder(q.variant, p.duration_days);
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;

    let shown = rows.filter((r) => (q.status ? r.status === q.status : r.status !== 'void'));
    let text: Map<string, string> | null = null;
    if (q.q) {
      const word = q.q.toLowerCase();
      text = await textOf(shown.map((r) => r.id), p);
      shown = shown.filter((r) => refOf(r.id).includes(word) || text!.get(r.id)?.toLowerCase().includes(word));
    }
    if (q.sort === 'new')
      shown.sort(
        (x, y) =>
          Date.parse(y.created_at) - Date.parse(x.created_at) ||
          Date.parse(x.set.created_at) - Date.parse(y.set.created_at) ||
          (x.slot ?? 99) - (y.slot ?? 99),
      );
    const totalPages = Math.max(1, Math.ceil(shown.length / q.size));
    const page = Math.min(q.page, totalPages);
    const list = shown.slice((page - 1) * q.size, page * q.size);
    const ids = list.map((r) => r.id);
    text ??= await textOf(ids, p);

    // อัปเดตล่าสุด = เหตุการณ์ล่าสุดของชิ้นนั้น (ลงของ แก้ พัก ขาย)
    const updated = new Map<string, string>();
    if (ids.length) {
      const events = unwrap(
        await db().from('inventory_events').select('inventory_id, created_at').in('inventory_id', ids).order('created_at', { ascending: false }).limit(PAGE),
      ) as { inventory_id: string; created_at: string }[];
      for (const e of events) if (!updated.has(e.inventory_id)) updated.set(e.inventory_id, e.created_at);
      logger.info('premium.items_viewed', { actor: a.userId, variant: q.variant, count: ids.length });
    }
    return {
      items: list.map((r) => ({
        id: r.id,
        ref: refOf(r.id),
        set_id: r.set_id,
        slot: r.slot,
        status: r.status,
        text: text!.get(r.id) ?? '',
        missing: r.missing_fields ?? [],
        /** พร้อมขายแต่ระบบไม่หยิบ เพราะวันหมดอายุสั้นกว่าจำนวนวันที่ขาย */
        too_soon: r.status === 'available' && !sellable(r),
        updated_at: updated.get(r.id) ?? r.created_at,
      })),
      counts,
      meta: { page, pageSize: q.size, total: shown.length, totalPages },
    };
  },

  /** POST /admin/premium/variants/:id/withdraw { count } — ดึงชิ้นที่จะขายก่อนออกมาใช้เอง แล้วเลิกขายทันที */
  async withdraw(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const variant = variantId.parse(id);
    const { count } = withdrawInput.parse(input);
    const p = await pack(variant);
    const { rows } = await rowsInSaleOrder(variant, p.duration_days);
    const pick = rows.filter((r) => r.status === 'available').slice(0, count);
    if (!pick.length) throw errors.unprocessable('no_stock', 'ไม่มีสต๊อกพร้อมขายให้ดึงออก');
    // ถอดรหัสก่อนเลิกขาย: อ่านไม่ได้ = ไม่แตะสต๊อก
    const text = await textOf(pick.map((r) => r.id), p);
    const taken = new Set<string>();
    for (let i = 0; i < pick.length; i += CHUNK) {
      // เช็กสถานะเดิมซ้ำ: ชิ้นที่ลูกค้าเพิ่งซื้อตัดหน้าไปจะไม่ถูกดึง
      const done = unwrap(
        await db().from('inventory').update({ status: 'void' }).in('id', pick.slice(i, i + CHUNK).map((r) => r.id)).eq('status', 'available').select('id'),
      ) as { id: string }[];
      for (const d of done) taken.add(d.id);
    }
    const out = pick.filter((r) => taken.has(r.id));
    await logEvents(out, 'ดึงออก', a.userId);
    logger.info('premium.items_withdrawn', { actor: a.userId, variant, count: out.length });
    return { items: out.map((r) => ({ ref: refOf(r.id), text: text.get(r.id) ?? '' })) };
  },

  /** POST /admin/premium/variants/:id/clear — ลบทุกชิ้นที่ยังไม่ขายของแพ็กเกจ */
  async clear(actor: Actor | null, id: string) {
    const a = requirePermission(actor, 'inventory.manage');
    const variant = variantId.parse(id);
    const p = await pack(variant);
    const { rows } = await rowsInSaleOrder(variant, p.duration_days);
    const pick = rows.filter((r) => UNSOLD.includes(r.status));
    let removed = 0;
    for (let i = 0; i < pick.length; i += CHUNK) {
      const part = pick.slice(i, i + CHUNK);
      const done = unwrap(
        await db().from('inventory').update({ status: 'void' }).in('id', part.map((r) => r.id)).in('status', UNSOLD).select('id'),
      ) as { id: string }[];
      const ok = new Set(done.map((d) => d.id));
      await logEvents(part.filter((r) => ok.has(r.id)), 'ลบทั้งหมด', a.userId);
      removed += done.length;
    }
    logger.info('premium.items_cleared', { actor: a.userId, variant, count: removed });
    return { removed };
  },
};
