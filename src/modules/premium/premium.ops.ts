import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { sendPremiumReport } from '../../shared/mail/email.service';
import { readSetting } from '../settings/read-setting';

/**
 * แอปพรีเมียม ระยะ 3: แจ้งหมดอายุ · รายงานต้นทุน/กำไรตามรอบรับเข้า · รายงานทางอีเมล/Telegram
 *   แจ้งหมดอายุ = cron 'premium-reminders' ทุกชั่วโมง → DB premium_expiry_reminders (แจ้งในเว็บ + คิวอีเมล 'unit_expiring')
 *   รายงาน     = GET /admin/premium/report (หน้า /admin/premium แท็บ รายงาน)
 *   ส่งรายงาน  = cron 'premium-report' วันละครั้ง (ค่าตั้ง premium_ops: ทุกวัน/ทุกวันจันทร์) → อีเมล + Telegram
 * ตัวเลขทั้งหมดเป็นสตางค์ ไม่มีข้อมูลลูกค้าหรือค่าความลับ
 */

const DAY = 86_400_000;
const TH = 7 * 3_600_000; // เวลาไทย UTC+7 (ไม่มีเวลาออมแสง)
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PAID = ['paid', 'processing', 'delivered'];

/** วันที่ไทย 'YYYY-MM-DD' → เวลาเริ่มวันนั้น (UTC) */
const startOfThaiDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - TH);
/** เวลา → วันที่ไทย 'YYYY-MM-DD' */
const thaiDate = (t: number) => new Date(t + TH).toISOString().slice(0, 10);
const baht = (s: number) => `฿${(s / 100).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type ItemRow = {
  id: string;
  quantity: number;
  unit_price_satang: number;
  unit_cost_satang: number;
  renews_unit_id: string | null;
  delivery_note: string | null;
  order: { amount_satang: number; subtotal_satang: number; status: string; paid_at: string | null } | null;
};

/** รายได้จริงของรายการ (หักส่วนลดของออเดอร์ตามสัดส่วน) */
const itemRevenue = (it: ItemRow) => {
  const o = it.order;
  if (!o || !o.subtotal_satang) return 0;
  return Math.round((it.unit_price_satang * it.quantity * o.amount_satang) / o.subtotal_satang);
};

export type PremiumReport = Awaited<ReturnType<typeof buildReport>>;

/**
 * สร้างรายงานช่วง [from, to] (วันที่ไทย รวมทั้งสองวัน)
 *   totals   = ยอดขายแอปพรีเมียมที่จ่ายในช่วงนี้ (ซื้อใหม่ / ต่ออายุ / คืนเงิน)
 *   receipts = รอบรับเข้าที่รับในช่วงนี้ + ยอดขายตลอดอายุของรอบนั้น (ต้นทุนรอบ vs รายได้จากจอที่ขาย + ต่ออายุ)
 */
export async function buildReport(from: string, to: string) {
  const start = startOfThaiDay(from).toISOString();
  const end = new Date(startOfThaiDay(to).getTime() + DAY).toISOString();

  // ---------------- ยอดขายในช่วง (ออเดอร์ที่จ่ายในช่วง → รายการแอปพรีเมียมของออเดอร์นั้น) ----------------
  const { data: paidOrders } = await db()
    .from('orders')
    .select('id, amount_satang, subtotal_satang, status, paid_at')
    .gte('paid_at', start)
    .lt('paid_at', end)
    .limit(20000);
  const orderById = new Map(
    ((paidOrders ?? []) as (NonNullable<ItemRow['order']> & { id: string })[]).map((o) => [o.id, o]),
  );
  const totals = { orders: 0, units: 0, renewals: 0, revenue_satang: 0, cost_satang: 0, profit_satang: 0, refunded_satang: 0 };
  const orders = new Set<string>();
  const ids = [...orderById.keys()];
  for (let i = 0; i < ids.length; i += 200) {
    const { data: rows } = await db()
      .from('order_items')
      .select('id, order_id, quantity, unit_price_satang, unit_cost_satang, renews_unit_id, delivery_note')
      .in('order_id', ids.slice(i, i + 200))
      .not('snapshot', 'is', null);
    for (const row of (rows ?? []) as (Omit<ItemRow, 'order'> & { order_id: string })[]) {
      const it: ItemRow = { ...row, order: orderById.get(row.order_id) ?? null };
      const rev = itemRevenue(it);
      if (it.delivery_note === 'refunded' || it.order?.status === 'refunded') {
        totals.refunded_satang += rev;
        continue;
      }
      if (!it.order || !PAID.includes(it.order.status)) continue;
      orders.add(row.order_id);
      if (it.renews_unit_id) totals.renewals += it.quantity;
      else totals.units += it.quantity;
      totals.revenue_satang += rev;
      totals.cost_satang += it.unit_cost_satang * it.quantity;
    }
  }
  totals.orders = orders.size;
  totals.profit_satang = totals.revenue_satang - totals.cost_satang;

  // ---------------- ตามรอบรับเข้า ----------------
  const { data: recRows } = await db()
    .from('stock_receipts')
    .select('id, variant_id, received_at, source, cost_satang, variant:product_variants(name, product:products(name))')
    .gte('received_at', from)
    .lte('received_at', to)
    .order('received_at', { ascending: false })
    .limit(300);
  const receipts = (recRows ?? []) as unknown as {
    id: string;
    variant_id: string;
    received_at: string;
    source: string | null;
    cost_satang: number;
    variant: { name: string; product: { name: string } | null } | null;
  }[];
  if (!receipts.length) return { from, to, totals, receipts: [] };

  const { data: setRows } = await db()
    .from('stock_sets')
    .select('id, receipt_id, units:inventory(id, status, delivered_order_item_id)')
    .in('receipt_id', receipts.map((r) => r.id));
  const sets = (setRows ?? []) as unknown as {
    receipt_id: string;
    units: { id: string; status: string; delivered_order_item_id: string | null }[];
  }[];
  const units = sets.flatMap((s) => s.units.map((u) => ({ ...u, receipt_id: s.receipt_id })));
  const unitIds = units.map((u) => u.id);
  const itemIds = [...new Set(units.map((u) => u.delivered_order_item_id).filter((x): x is string => Boolean(x)))];

  // จอที่ส่งแทนเคลม = ไม่มีรายได้เพิ่ม (รายได้นับที่จอเดิมแล้ว)
  const [soldItems, renewItems, claimRows] = await Promise.all([
    itemIds.length
      ? db()
          .from('order_items')
          .select('id, quantity, unit_price_satang, unit_cost_satang, renews_unit_id, delivery_note, order:orders(amount_satang, subtotal_satang, status, paid_at)')
          .in('id', itemIds)
      : Promise.resolve({ data: [] }),
    unitIds.length
      ? db()
          .from('order_items')
          .select('id, quantity, unit_price_satang, unit_cost_satang, renews_unit_id, delivery_note, order:orders(amount_satang, subtotal_satang, status, paid_at)')
          .in('renews_unit_id', unitIds)
      : Promise.resolve({ data: [] }),
    unitIds.length
      ? db().from('premium_claims').select('replacement_unit_id').in('replacement_unit_id', unitIds)
      : Promise.resolve({ data: [] }),
  ]);
  const byItem = new Map(((soldItems.data ?? []) as unknown as ItemRow[]).map((i) => [i.id, i]));
  const replacements = new Set(((claimRows.data ?? []) as { replacement_unit_id: string }[]).map((c) => c.replacement_unit_id));
  const renewByUnit = new Map<string, number>();
  for (const it of (renewItems.data ?? []) as unknown as ItemRow[])
    if (it.order && PAID.includes(it.order.status))
      renewByUnit.set(it.renews_unit_id!, (renewByUnit.get(it.renews_unit_id!) ?? 0) + itemRevenue(it));

  return {
    from,
    to,
    totals,
    receipts: receipts.map((r) => {
      const mine = units.filter((u) => u.receipt_id === r.id);
      let sold = 0;
      let revenue = 0;
      let renewRevenue = 0;
      for (const u of mine) {
        renewRevenue += renewByUnit.get(u.id) ?? 0;
        const it = u.delivered_order_item_id ? byItem.get(u.delivered_order_item_id) : undefined;
        if (!it || replacements.has(u.id) || !it.order || !PAID.includes(it.order.status)) continue;
        sold++;
        revenue += Math.round(itemRevenue(it) / Math.max(it.quantity, 1));
      }
      return {
        receipt_id: r.id,
        variant_id: r.variant_id,
        name: `${r.variant?.product?.name ?? ''} · ${r.variant?.name ?? ''}`,
        received_at: r.received_at,
        source: r.source,
        cost_satang: r.cost_satang,
        units: mine.filter((u) => u.status !== 'void').length,
        sold,
        available: mine.filter((u) => u.status === 'available').length,
        replaced: mine.filter((u) => replacements.has(u.id)).length,
        revenue_satang: revenue,
        renew_revenue_satang: renewRevenue,
        profit_satang: revenue + renewRevenue - r.cost_satang,
      };
    }),
  };
}

export const premiumOps = {
  /** GET /admin/premium/report?from=YYYY-MM-DD&to=YYYY-MM-DD (ไม่ส่ง = 30 วันล่าสุด) */
  async report(actor: Actor | null, q: { from?: string; to?: string }) {
    requirePermission(actor, 'inventory.manage');
    const to = q.to && DATE.test(q.to) ? q.to : thaiDate(Date.now());
    const from = q.from && DATE.test(q.from) ? q.from : thaiDate(Date.parse(`${to}T00:00:00Z`) - 29 * DAY);
    if (from > to) throw errors.badRequest('วันเริ่มต้องไม่เกินวันสิ้นสุด');
    if (Date.parse(to) - Date.parse(from) > 366 * DAY) throw errors.badRequest('เลือกช่วงได้ไม่เกิน 1 ปี');
    return buildReport(from, to);
  },
};

/** cron 'premium-reminders' — แจ้งลูกค้าก่อนสิทธิ์หมด (ครั้งเดียวต่อรอบอายุ ต่ออายุแล้วแจ้งรอบใหม่ได้) */
export async function runExpiryReminders() {
  const s = await readSetting('premium_ops');
  const n = unwrap(
    await db().rpc('premium_expiry_reminders', { p_days: s.remind_days, p_email: s.remind_email }),
  ) as number;
  return { reminded: n };
}

/**
 * cron 'premium-report' — วันละครั้ง (08:00 เวลาไทย)
 *   daily = สรุปเมื่อวาน · weekly = ทุกวันจันทร์ สรุป 7 วันก่อนหน้า
 *   อีเมล (report_emails) + Telegram (เหตุการณ์ report) · กันส่งซ้ำด้วย idempotency key ต่อวัน
 */
export async function runPremiumReport(now = Date.now()) {
  const s = await readSetting('premium_ops');
  if (!s.report_enabled) return { skipped: 'disabled' };
  const today = thaiDate(now);
  if (s.report_frequency === 'weekly' && new Date(now + TH).getUTCDay() !== 1) return { skipped: 'not_monday' };
  const days = s.report_frequency === 'weekly' ? 7 : 1;
  const to = thaiDate(Date.parse(`${today}T00:00:00Z`) - DAY);
  const from = thaiDate(Date.parse(`${today}T00:00:00Z`) - days * DAY);
  const r = await buildReport(from, to);
  const title = days === 1 ? `รายงานแอปพรีเมียม ${to}` : `รายงานแอปพรีเมียม ${from} – ${to}`;
  const lines: [string, string][] = [
    ['คำสั่งซื้อ', String(r.totals.orders)],
    ['ขายใหม่ (จอ/ชิ้น)', String(r.totals.units)],
    ['ต่ออายุ', String(r.totals.renewals)],
    ['รายได้', baht(r.totals.revenue_satang)],
    ['ต้นทุน', baht(r.totals.cost_satang)],
    ['กำไรขั้นต้น', baht(r.totals.profit_satang)],
    ['คืนเงิน', baht(r.totals.refunded_satang)],
    ['รอบรับเข้าใหม่', String(r.receipts.length)],
  ];
  const to_ = s.report_emails
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
    .slice(0, 10);
  let emailed = false;
  if (to_.length) emailed = await sendPremiumReport({ to: to_, title, lines, key: `${s.report_frequency}/${to}` });
  // Telegram ผ่านคิว (ส่งเมื่อเปิด Telegram + เหตุการณ์ "รายงาน")
  await db().rpc('queue_telegram', {
    p_event: 'report',
    p_text: `📊 ${title}\n${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}`,
  });
  logger.info('premium.report_sent', { from, to, emailed });
  return { from, to, emailed };
}
