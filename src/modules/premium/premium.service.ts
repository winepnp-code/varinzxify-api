import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { env, requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { getOmise } from '../../shared/payments/services/omise.service';
import {
  decryptSecret,
  encryptSecret,
} from '../../shared/security/services/crypto.service';
import { afterOrderPaid } from '../orders/order.fulfillment';
import { paymentRepository } from '../payments/payment.repository';
import { isRemovedVariant, REMOVED_PREFIX } from '../products/removed-variant';
import { readSetting } from '../settings/read-setting';

import {
  buyNowInput,
  claimRejectInput,
  claimReplaceInput,
  directBuyInput,
  itemRefundInput,
  renewInput,
  FIELD_KINDS,
  formTemplateInput,
  isSecretKind,
  premiumUnitPayload,
  setNotifyInput,
  setPauseInput,
  setUpdateInput,
  stockSaveInput,
  type TemplateField,
  unitClaimInput,
  unitsBulkInput,
  USAGE_RULE_KEY,
  variantSetupInput,
} from './dtos/premium.dto';
import { adoptOldStock } from './premium.old-stock';
import { runOutbox } from './premium.outbox';
import { buildUnits, identityOf, isDateKind, type StockForm } from './premium.stock';

/**
 * ระบบขายและส่งแอปพรีเมียมอัตโนมัติ (ระยะ 1) — README.md ในโฟลเดอร์นี้
 *   หลังบ้าน: แม่แบบฟอร์ม · ตั้งค่าแพ็กเกจ (แม่แบบ + กฎ) · เพิ่มสต๊อกหลายฟอร์ม/แตกจอ · รายการหน่วย · พักชุด · คัดลอกสินค้า
 *   หน้าร้าน: ข้อมูลก่อนซื้อ · ซื้อทันที (DB buy_now ธุรกรรมเดียว ไม่มีการจอง) · ข้อมูลรับสินค้าของออเดอร์ (เจ้าของ/แอดมินเท่านั้น)
 * ค่าความลับ (รหัสผ่าน PIN โค้ด ลิงก์) เข้ารหัสด้วย INVENTORY_ENCRYPTION_KEY และไม่ถูกเขียนลง log
 */

const key = () => requireEnv('INVENTORY_ENCRYPTION_KEY');
// ตรวจรหัสแพ็กเกจจาก query string ก่อนส่งเข้าฐานข้อมูล (ไม่ใช่ uuid = 400 ไม่ใช่ 500)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Variant = {
  id: string;
  name: string;
  product_id: string;
  form_template_id: string | null;
  rule_set_ids: string[];
  expiry_mode: 'none' | 'fixed' | 'from_paid';
  claim_days: number | null;
  claim_replacement_limit: number | null;
  duration_days: number | null;
  delivery_mode: string;
  sale_type: string;
  lead_days_min: number | null;
  lead_days_max: number | null;
  renewable: boolean;
  reseller_price_satang: number | null;
  reseller_quota: number | null;
  reseller_quota_period: 'day' | 'month';
  provider_connector_id: string | null;
};
type Rule = {
  id: string;
  title: string;
  body: string;
  phase: 'before' | 'after' | 'both';
  version: number;
  active: boolean;
};

const VARIANT_COLUMNS =
  'id, name, product_id, form_template_id, rule_set_ids, expiry_mode, claim_days, claim_replacement_limit, duration_days, delivery_mode, sale_type, lead_days_min, lead_days_max, renewable, reseller_price_satang, reseller_quota, reseller_quota_period, provider_connector_id';

async function variantById(id: string) {
  return unwrap(
    await db().from('product_variants').select(VARIANT_COLUMNS).eq('id', id).maybeSingle(),
    'แพ็กเกจ',
  ) as Variant;
}

async function templateFields(id: string | null): Promise<TemplateField[]> {
  if (!id) return [];
  const t = unwrap(
    await db().from('form_templates').select('fields').eq('id', id).maybeSingle(),
    'แม่แบบฟอร์ม',
  ) as { fields: TemplateField[] };
  return t.fields;
}

/** กฎของแพ็กเกจ ตามลำดับที่ตั้งไว้ (เฉพาะที่เปิดใช้) */
async function rulesFor(ids: string[]): Promise<Rule[]> {
  if (!ids.length) return [];
  const rows = unwrap(
    await db().from('rule_sets').select('id, title, body, phase, version, active').in('id', ids),
  ) as Rule[];
  return ids
    .map((id) => rows.find((r) => r.id === id))
    .filter((r): r is Rule => Boolean(r && r.active));
}

const showBefore = (r: Rule) => r.phase === 'before' || r.phase === 'both';

/** ตรวจเคลม: ทีมสต๊อก (inventory.manage) หรือทีมดูแลลูกค้า (support.manage) */
function requireClaimStaff(actor: Actor | null) {
  const a = requireActor(actor);
  if (!a.permissions.has('inventory.manage') && !a.permissions.has('support.manage')) throw errors.forbidden();
  return a;
}

type ClaimRow = {
  id: string;
  status: string;
  reason: string;
  admin_note: string | null;
  created_at: string;
  decided_at: string | null;
  order_id: string;
  unit_id: string;
  replacement_unit_id: string | null;
  order: { order_no: string; email: string } | null;
  item: { snapshot: { product_name: string; variant_name: string } | null } | null;
  unit: { slot: number | null; variant_id: string; set_id: string | null } | null;
  replacement: { slot: number | null } | null;
};

/** ค่าความลับในรายงานซ้ำ: แสดงแค่หัว-ท้าย (เช่น โค้ด AB…34) */
const mask = (v: string) => (v.length <= 4 ? '••••' : `${v.slice(0, 2)}…${v.slice(-2)}`);

type Duplicate = { form_no: number; slot: number | null; label: string; value: string; where: 'batch' | 'stock' };

/**
 * ตรวจรายการซ้ำก่อนบันทึกสต๊อก (นำเข้า CSV / ฟอร์มปกติ)
 *   batch = ในชุดที่ส่งมาเอง (บัญชีเดียวกัน + จอเดียวกัน) · stock = ซ้ำกับสต๊อกเดิมของแพ็กเกจ (ยกเว้นจอที่ยกเลิกแล้ว)
 *   ชุดที่ client_key ตรงกับที่ส่งมา = การกดบันทึกซ้ำ ไม่นับว่าซ้ำ
 */
/**
 * ฟอร์มที่บันทึกพร้อมกันได้เวลาสร้างเท่ากัน → ขยับเวลาตามเลขฟอร์ม (มิลลิวินาที)
 *   ฐานข้อมูลจึงขายฟอร์ม 1 ให้หมดก่อนแล้วค่อยฟอร์ม 2 (premium_allocate / buy_now เรียงด้วย created_at)
 *   บันทึกซ้ำไม่ขยับเพิ่ม เพราะคิดจากเวลาของรอบรับเข้า
 */
async function keepFormOrder(receiptId: string) {
  const { data } = await db()
    .from('stock_sets')
    .select('id, form_no, receipt:stock_receipts(created_at)')
    .eq('receipt_id', receiptId);
  const rows = (data ?? []) as unknown as { id: string; form_no: number; receipt: { created_at: string } }[];
  await Promise.all(
    rows.map((s) =>
      db()
        .from('stock_sets')
        .update({ created_at: new Date(Date.parse(s.receipt.created_at) + s.form_no).toISOString() })
        .eq('id', s.id),
    ),
  );
}

async function findDuplicates(
  variantId: string,
  fields: TemplateField[],
  forms: { form_no: number; form: { client_key: string; values: Record<string, string>; slots: number[] } }[],
): Promise<Duplicate[]> {
  const hasSlot = fields.some((f) => f.audience === 'stock' && f.kind === 'slot');
  const slotsOf = (slots: number[]) => (hasSlot && slots.length ? slots : [null]);
  const show = (id: { kind: string; value: string }) => (isSecretKind(id.kind) ? mask(id.value) : id.value);
  const seen = new Map<string, { form_no: number; slot: number | null; label: string; value: string }>();
  const dups: Duplicate[] = [];
  for (const b of forms) {
    const id = identityOf(fields, b.form.values);
    if (!id) continue;
    for (const slot of slotsOf(b.form.slots)) {
      const k = `${id.value}|${slot ?? 0}`;
      if (seen.has(k)) dups.push({ form_no: b.form_no, slot, label: id.label, value: show(id), where: 'batch' });
      else seen.set(k, { form_no: b.form_no, slot, label: id.label, value: show(id) });
    }
  }
  if (!seen.size) return dups;
  const mine = new Set(forms.map((b) => b.form.client_key));
  const sets = (unwrap(
    await db()
      .from('stock_sets')
      .select('client_key, fields, data_ciphertext, units:inventory(slot, status)')
      .eq('variant_id', variantId)
      .limit(2000),
  ) ?? []) as { client_key: string; fields: TemplateField[]; data_ciphertext: string; units: { slot: number | null; status: string }[] }[];
  const found = new Set<string>();
  for (const s of sets) {
    if (mine.has(s.client_key)) continue;
    const d = JSON.parse(decryptSecret(s.data_ciphertext, key())) as StockForm;
    const id = identityOf(s.fields, d.values ?? {});
    if (!id) continue;
    for (const u of s.units) {
      if (u.status === 'void') continue;
      const k = `${id.value}|${u.slot ?? 0}`;
      const hit = seen.get(k);
      if (hit && !found.has(k)) {
        found.add(k);
        dups.push({ ...hit, where: 'stock' });
      }
    }
  }
  return dups.sort((x, y) => x.form_no - y.form_no);
}

/**
 * ส่งรายการที่จ่ายแล้วแต่รอของ (DB premium_fulfil_waiting) — เรียกหลังเพิ่มสต๊อก, cron 'premium-fulfil' และปุ่ม "ส่งตอนนี้"
 * ล้มเหลว = แค่ log (ไม่ทำให้การบันทึกสต๊อกล้ม) · ลูกค้าได้แจ้งเตือนในเว็บจาก DB
 */
export async function fulfilWaiting(variantId: string | null = null, itemId: string | null = null) {
  const { data, error } = await db().rpc('premium_fulfil_waiting', { p_variant: variantId, p_item: itemId });
  if (error) {
    logger.warn('premium.fulfil_failed', { variant: variantId, item: itemId, err: error.message });
    return 0;
  }
  return Number(data ?? 0);
}

function encryptUnits(units: ReturnType<typeof buildUnits>['units']) {
  return units.map((u) => ({
    slot: u.slot,
    ciphertext: encryptSecret(JSON.stringify(u.payload), key()),
    ready: u.ready,
    missing: u.missing,
  }));
}

// ===================================================================
// ตัวช่วยของการซื้อ (ซื้อทันที / จ่ายตรง / ต่ออายุ)
// ===================================================================

/**
 * ตรวจช่องที่ลูกค้ากรอกก่อนซื้อ + สร้างสำเนากฎ/รูปแบบแสดงผล ณ ตอนซื้อ (ร้านแก้ภายหลังไม่กระทบออเดอร์นี้)
 * ใช้โดย: buy (ยอดเงิน) และ buyDirect (QR/บัตร)
 */
async function prepareBuy(data: { variant_id: string; inputs: Record<string, string> }) {
  const v = await variantById(data.variant_id);
  if (!v.form_template_id) throw errors.unprocessable('not_instant', 'แพ็กเกจนี้ไม่ได้ขายแบบซื้อทันที');
  const fields = await templateFields(v.form_template_id);
  const inputs: { key: string; label: string; value: string }[] = [];
  for (const f of fields.filter((x) => x.audience === 'buyer')) {
    const value = (data.inputs[f.key] ?? '').trim();
    if (f.required && !value) throw errors.unprocessable('input_required', `กรุณากรอก${f.label}`);
    if (value && f.kind === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
      throw errors.unprocessable('input_invalid', `${f.label} ไม่ถูกต้อง`);
    if (value) inputs.push({ key: f.key, label: f.label, value });
  }
  const rules = await rulesFor(v.rule_set_ids);
  const snapshot = {
    claim_replacement_limit: v.claim_replacement_limit,
    invite_accept_hours: v.form_template_id === 'b8a44000-0000-4000-8000-000000000003' ? 24 : null,
    rules: rules.map(({ id, title, body, phase, version }) => ({ id, title, body, phase, version })),
    display: fields
      .filter((f) => f.audience === 'stock' && f.deliver)
      .map(({ key, kind, label }) => ({ key, kind, label, secret: isSecretKind(kind) })),
  };
  return { inputs, snapshot };
}

/**
 * ผลจากฟังก์ชันสร้างออเดอร์ในฐานข้อมูล → { order_id, existing }
 *   out_of_stock:<เหลือ> = 409 พร้อมจำนวนที่เหลือ · reseller_quota:<เหลือ> = 409 โควตาตัวแทน
 *   คำขอซ้ำพร้อมกันด้วย key เดิมชน unique → คืนออเดอร์ที่สำเร็จแล้ว
 */
async function placedOrRetry(userId: string, idempotencyKey: string, res: unknown, error: { message: string; code?: string } | null) {
  if (!error) return res as { order_id: string; existing: boolean };
  const msg = error.message ?? '';
  if (msg.startsWith('out_of_stock')) {
    const left = Number(msg.split(':')[1] ?? 0) || 0;
    throw new AppError(
      409,
      'out_of_stock',
      left ? `เหลือพร้อมขาย ${left} ที่ กรุณาปรับจำนวนแล้วกดซื้ออีกครั้ง` : 'สินค้าหมดแล้ว',
      { available: left },
    );
  }
  if (msg.startsWith('reseller_quota')) {
    const left = Number(msg.split(':')[1] ?? 0) || 0;
    throw new AppError(
      409,
      'reseller_quota',
      left ? `โควตาตัวแทนรอบนี้เหลือ ${left} ชิ้น` : 'ใช้โควตาตัวแทนรอบนี้ครบแล้ว',
      { quota_left: left },
    );
  }
  if (error.code === '23505' || msg.includes('orders_user_id_idempotency_key')) {
    const { data: o } = await db()
      .from('orders')
      .select('id')
      .eq('user_id', userId)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    if (o) return { order_id: (o as { id: string }).id, existing: true };
  }
  unwrap({ data: null, error });
  throw errors.badRequest();
}

/** จำนวนรายการที่จ่ายแล้วรอของ แยกตามแพ็กเกจ (DB: order_items.delivery_note = paid_no_stock) */
async function waitingCounts(variantIds: string[]) {
  const counts = new Map<string, number>();
  if (!variantIds.length) return counts;
  const { data } = await db()
    .from('order_items')
    .select('variant_id, order:orders!inner(status)')
    .in('variant_id', variantIds)
    .eq('delivery_note', 'paid_no_stock')
    .is('delivered_at', null)
    .eq('order.status', 'processing');
  for (const r of (data ?? []) as { variant_id: string }[]) counts.set(r.variant_id, (counts.get(r.variant_id) ?? 0) + 1);
  return counts;
}

/** ลำดับคิวของออเดอร์ที่รอของ (DB premium_queue_position) · ไม่ได้รอ = null */
async function queuePosition(orderId: string) {
  const { data } = await db()
    .from('order_items')
    .select('id')
    .eq('order_id', orderId)
    .eq('delivery_note', 'paid_no_stock')
    .is('delivered_at', null)
    .limit(1);
  const item = (data ?? [])[0] as { id: string } | undefined;
  return item ? itemQueuePosition(item.id) : null;
}

async function itemQueuePosition(itemId: string) {
  const { data } = await db().rpc('premium_queue_position', { p_item: itemId });
  return data == null ? null : Number(data);
}

async function ownOrder(userId: string, orderId: string) {
  const order = unwrap(
    await db()
      .from('orders')
      .select('id, order_no, status, amount_satang, user_id, reserved_until')
      .eq('id', orderId)
      .maybeSingle(),
    'คำสั่งซื้อ',
  ) as { id: string; order_no: string; status: string; amount_satang: number; user_id: string; reserved_until: string | null };
  if (order.user_id !== userId) throw errors.notFound('คำสั่งซื้อ');
  return order;
}

/** ทำงานคิวของออเดอร์นี้ทันที: อีเมล/แจ้งเตือน (ref = ออเดอร์) + ขอสิทธิ์จากผู้ให้บริการ (ref = รายการ) */
async function runOrderJobs(orderId: string) {
  const { data } = await db()
    .from('order_items')
    .select('id')
    .eq('order_id', orderId)
    .eq('delivery_note', 'provider_pending');
  for (const ref of [orderId, ...((data ?? []) as { id: string }[]).map((i) => i.id)])
    await runOutbox({ ref, limit: 1 }).catch((err) =>
      logger.warn('premium.notify_deferred', { ref, err: String(err) }),
    );
}

/** ช่องทางจ่ายตรงที่เปิดได้จริง: เปิดในค่าตั้ง premium + ตั้ง OMISE_SECRET_KEY ที่ API แล้ว */
async function directMethods() {
  const s = await readSetting('premium');
  const omise = Boolean(env().OMISE_SECRET_KEY);
  return { promptpay: omise && s.direct_promptpay, card: omise && s.direct_card };
}

type PaymentNext =
  | { type: 'qr'; qr_url: string; expires_at: string | null }
  | { type: 'redirect'; url: string }
  | { type: 'paid' };

/** สร้างชาร์จ Omise ของออเดอร์จ่ายตรง (บันทึก payments) — เงินเข้าจริงยืนยันโดย webhook omise */
async function startDirectCharge(
  order: { id: string; amount_satang: number; reserved_until: string | null },
  method: 'promptpay' | 'card',
  cardToken?: string,
): Promise<PaymentNext> {
  const expiresAt = order.reserved_until ? new Date(order.reserved_until) : new Date(Date.now() + 15 * 60_000);
  if (method === 'promptpay') {
    const { charge, qrUrl } = await getOmise().createPromptPayCharge({
      amountSatang: order.amount_satang,
      orderId: order.id,
      expiresAt,
    });
    await paymentRepository.create({
      order_id: order.id,
      method: 'promptpay',
      provider: 'omise',
      amount_satang: order.amount_satang,
      provider_charge_id: charge.id,
      qr_url: qrUrl,
      expires_at: expiresAt.toISOString(),
    });
    return { type: 'qr', qr_url: qrUrl, expires_at: expiresAt.toISOString() };
  }
  const charge = await getOmise().createCardCharge({
    amountSatang: order.amount_satang,
    orderId: order.id,
    cardToken: cardToken!,
    returnUri: `${env().SITE_URL}/payment?order=${order.id}`,
  });
  const p = await paymentRepository.create({
    order_id: order.id,
    method: 'card',
    provider: 'omise',
    amount_satang: order.amount_satang,
    provider_charge_id: charge.id,
    authorize_uri: charge.authorize_uri,
    expires_at: expiresAt.toISOString(),
  });
  if (charge.status === 'successful' && charge.paid) {
    // บัตรที่ไม่ต้องยืนยัน 3DS: ตัดสต๊อก + ส่งของทันที (webhook ที่ตามมาจะเห็นว่าจ่ายแล้ว ไม่ทำซ้ำ)
    if (await paymentRepository.markPaid(order.id, p.id, charge.amount)) await afterOrderPaid(order.id);
    return { type: 'paid' };
  }
  if (charge.status === 'failed') throw new Error(charge.failure_message ?? 'card_failed');
  if (charge.authorize_uri) return { type: 'redirect', url: charge.authorize_uri };
  return { type: 'paid' };
}

/** งานค้าง (ระยะ 3): รายการจ่ายแล้วแต่ยังส่งไม่ได้ — ของไม่พอหลังเงินเข้า (จ่ายตรง) / รอผู้ให้บริการออกสิทธิ์ */
async function waitingItems() {
  const { data } = await db()
    .from('order_items')
    .select('id, quantity, delivery_note, variant_id, snapshot, order:orders(id, order_no, paid_at, payment_method, status, user_id)')
    .in('delivery_note', ['paid_no_stock', 'provider_pending'])
    .is('delivered_at', null)
    .limit(200);
  const rows = ((data ?? []) as unknown as {
    id: string;
    quantity: number;
    delivery_note: 'paid_no_stock' | 'provider_pending';
    variant_id: string;
    snapshot: { product_name?: string; variant_name?: string } | null;
    order: { id: string; order_no: string; paid_at: string | null; payment_method: string; status: string; user_id: string | null } | null;
  }[]).filter((r) => r.order?.status === 'processing');
  // ข้อความผิดพลาดล่าสุดของการขอสิทธิ์ (ไม่มีค่าความลับ)
  const providerIds = rows.filter((r) => r.delivery_note === 'provider_pending').map((r) => r.id);
  const errs = new Map<string, string | null>();
  if (providerIds.length) {
    const { data: ob } = await db().from('outbox').select('ref_id, last_error').eq('kind', 'provider_allocate').in('ref_id', providerIds);
    for (const o of (ob ?? []) as { ref_id: string; last_error: string | null }[]) errs.set(o.ref_id, o.last_error);
  }
  return rows
    .map((r) => ({
      item_id: r.id,
      order_id: r.order!.id,
      order_no: r.order!.order_no,
      paid_at: r.order!.paid_at,
      payment_method: r.order!.payment_method,
      reason: r.delivery_note,
      name: `${r.snapshot?.product_name ?? ''} · ${r.snapshot?.variant_name ?? ''}`,
      variant_id: r.variant_id,
      quantity: r.quantity,
      can_refund: Boolean(r.order!.user_id),
      error: errs.get(r.id)?.slice(0, 160) ?? null,
    }))
    .sort((x, y) => String(x.paid_at).localeCompare(String(y.paid_at)));
}

type RenewCtx = { slug: string | null; renewable: boolean; duration_days: number | null; price_satang: number };

/** ข้อมูลต่ออายุต่อแพ็กเกจ: เปิดต่ออายุไหม + ราคาของผู้ซื้อคนนี้ (ตัวแทน/VIP) + slug ไว้ "ซื้อซ้ำ" */
async function renewContext(userId: string, variantIds: string[]) {
  const out = new Map<string, RenewCtx>();
  if (!variantIds.length) return out;
  const { data } = await db()
    .from('product_variants')
    .select('id, renewable, duration_days, expiry_mode, active, provider_connector_id, product:products(slug, status)')
    .in('id', variantIds);
  for (const v of (data ?? []) as unknown as {
    id: string;
    renewable: boolean;
    duration_days: number | null;
    expiry_mode: string;
    active: boolean;
    provider_connector_id: string | null;
    product: { slug: string; status: string } | null;
  }[]) {
    const open = v.active && ['active', 'out_of_stock'].includes(v.product?.status ?? '');
    const renewable = open && v.renewable && Boolean(v.duration_days) && v.expiry_mode !== 'none' && !v.provider_connector_id;
    let price = 0;
    if (renewable) {
      const { data: pr } = await db().rpc('premium_price_for', { p_user: userId, p_variant: v.id });
      const p = ((pr ?? []) as { unit_price: number; vip_percent: number }[])[0];
      if (p) price = Number(p.unit_price) - Math.floor((Number(p.unit_price) * Number(p.vip_percent)) / 100);
    }
    out.set(v.id, {
      slug: open && v.product?.status === 'active' ? v.product.slug : null,
      renewable,
      duration_days: v.duration_days,
      price_satang: price,
    });
  }
  return out;
}

/**
 * ต่ออายุจอนี้ได้ไหม (คำนวณแบบเดียวกับ DB premium_renew_unit)
 *   ok = ชุดยังเปิดและใช้ได้ถึงวันใหม่ · set_ends = บัญชีหมดก่อน → เสนอ "ซื้อซ้ำ" · null = แพ็กเกจไม่เปิดต่ออายุ
 */
function renewOption(
  rc: RenewCtx | undefined,
  u: { account_expires_at: string | null; set_id: string | null },
  set: { status: string; expires_at: string | null } | undefined,
) {
  if (!rc?.renewable || !rc.duration_days || !u.set_id || !set) return null;
  const base = Math.max(u.account_expires_at ? Date.parse(u.account_expires_at) : 0, Date.now());
  const until = new Date(base + rc.duration_days * 86_400_000).toISOString();
  const ok = set.status === 'active' && (!set.expires_at || Date.parse(set.expires_at) >= Date.parse(until));
  return { status: ok ? ('ok' as const) : ('set_ends' as const), until, price_satang: rc.price_satang };
}

export const premiumService = {
  // ===================================================================
  // แม่แบบฟอร์ม (products.manage)
  // ===================================================================
  async templates(actor: Actor | null) {
    requirePermission(actor, 'products.manage');
    return unwrap(
      await db().from('form_templates').select('id, name, fields, updated_at').order('name'),
    );
  },

  async saveTemplate(actor: Actor | null, input: unknown, id?: string) {
    const a = requirePermission(actor, 'products.manage');
    const data = formTemplateInput.parse(input);
    const row = { ...data, updated_at: new Date().toISOString() };
    const saved = id
      ? unwrap(
          await db().from('form_templates').update(row).eq('id', id).select('id, name').maybeSingle(),
          'แม่แบบฟอร์ม',
        )
      : unwrap(
          await db()
            .from('form_templates')
            .insert({ ...row, created_by: a.userId })
            .select('id, name')
            .single(),
        );
    logger.info('premium.template_saved', { actor: a.userId, id: (saved as unknown as { id: string }).id });
    return saved;
  },

  async deleteTemplate(actor: Actor | null, id: string) {
    requirePermission(actor, 'products.manage');
    const { count } = await db()
      .from('product_variants')
      .select('id', { count: 'exact', head: true })
      .eq('form_template_id', id);
    if (count) throw errors.conflict('template_in_use', `แม่แบบนี้ใช้อยู่กับ ${count} แพ็กเกจ`);
    unwrap(await db().from('form_templates').delete().eq('id', id).select('id'));
    return { ok: true };
  },

  /** GET /admin/premium/variants — รายการแพ็กเกจทั้งหมด (ไว้เลือกในหน้าหลังบ้าน) + สต๊อกพร้อมขาย */
  async variants(actor: Actor | null) {
    requirePermission(actor, 'inventory.manage');
    const rows = unwrap(
      await db()
        .from('product_variants')
        .select('id, code, name, product_id, delivery_mode, sale_type, form_template_id, duration_days, sale_price_satang, active, product:products(name, status)')
        .order('product_id')
        .order('sort'),
    ) as unknown as {
      id: string;
      code: string;
      name: string;
      product_id: string;
      delivery_mode: string;
      sale_type: string;
      form_template_id: string | null;
      duration_days: number | null;
      sale_price_satang: number;
      active: boolean;
      product: { name: string; status: string } | null;
    }[];
    const { data: stock } = await db().from('variant_stock').select('variant_id, available');
    const avail = new Map(((stock ?? []) as { variant_id: string; available: number }[]).map((r) => [r.variant_id, r.available]));
    return rows
      .filter((r) => r.product?.status !== 'archived' && !isRemovedVariant(r))
      .map((r) => ({
        id: r.id,
        name: r.name,
        product_id: r.product_id,
        product_name: r.product?.name ?? '',
        delivery_mode: r.delivery_mode,
        sale_type: r.sale_type,
        premium: Boolean(r.form_template_id),
        form_template_id: r.form_template_id,
        duration_days: r.duration_days,
        price_satang: r.sale_price_satang,
        active: r.active,
        available: avail.get(r.id) ?? 0,
      }));
  },

  // ===================================================================
  // ตั้งค่าแพ็กเกจแบบพรีเมียม (แม่แบบ + กฎหลายชุดเรียงลำดับ + วันหมดอายุ)
  // ===================================================================
  async variantSetup(actor: Actor | null, variantId: string) {
    const staff = requireActor(actor);
    if (!staff.permissions.has('products.manage') && !staff.permissions.has('inventory.manage')) throw errors.forbidden();
    const v = await variantById(variantId);
    const [rules, templates] = await Promise.all([
      db().from('rule_sets').select('id, title, body, phase, active, version').order('sort').order('title'),
      db().from('form_templates').select('id, name, fields').order('name'),
    ]);
    const { data: product } = await db()
      .from('products')
      .select('id, name, slug')
      .eq('id', v.product_id)
      .maybeSingle();
    return {
      variant: v,
      product,
      rules: unwrap(rules),
      templates: unwrap(templates),
      selected_rules: await rulesFor(v.rule_set_ids),
    };
  },

  async saveVariantSetup(actor: Actor | null, variantId: string, input: unknown) {
    const a = requirePermission(actor, 'products.manage');
    const data = variantSetupInput.parse(input);
    const v = await variantById(variantId);
    if (data.form_template_id && v.delivery_mode !== 'inventory')
      throw errors.unprocessable('delivery_mode', 'แพ็กเกจแบบพรีเมียมต้องใช้วิธีส่ง "สต๊อก" (inventory)');
    // แอปพรีเมียมเลือกได้ พร้อมส่ง (instant) / พรีออเดอร์ (preorder) · สั่งทำยังไม่รองรับ
    if (data.form_template_id && v.sale_type !== 'instant' && v.sale_type !== 'preorder')
      throw errors.unprocessable('sale_type', 'แพ็กเกจแบบพรีเมียมต้องเป็นแบบ "พร้อมส่ง" หรือ "พรีออเดอร์"');
    if ((await rulesFor(data.rule_set_ids)).length !== new Set(data.rule_set_ids).size)
      throw errors.badRequest('ชุดกฎบางรายการถูกลบหรือปิดใช้งาน กรุณาเลือกใหม่');
    // ของที่ลงไว้ก่อนใช้ระบบรายจอ → ย้ายเข้าตารางใหม่ก่อนเปลี่ยน จะได้ขายต่อได้ (premium.old-stock.ts)
    if (data.form_template_id) await adoptOldStock(variantId, a.userId);
    unwrap(
      await db().from('product_variants').update(data).eq('id', variantId).select('id'),
    );
    logger.info('premium.variant_setup', { actor: a.userId, variant: variantId });
    return { ok: true };
  },

  async ruleUsage(actor: Actor | null, id: string) {
    requirePermission(actor, 'products.manage');
    if (!UUID.test(id)) throw errors.notFound('ชุดกฎ');
    const variants = unwrap(await db().from('product_variants')
      .select('name,product:products(name)').contains('rule_set_ids', [id]).order('name'));
    return variants.map(row => [Array.isArray(row.product) ? row.product[0]?.name : (row.product as { name: string } | null)?.name, row.name].filter(Boolean).join(' · '));
  },

  // ===================================================================
  // เพิ่มสต๊อกหลายฟอร์ม (inventory.manage)
  // ===================================================================
  async saveStock(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = stockSaveInput.parse(input);
    const v = await variantById(data.variant_id);
    const templateId = v.form_template_id ?? data.form_template_id;
    if (!templateId)
      throw errors.unprocessable('no_template', 'แพ็กเกจนี้ยังไม่ได้เลือกแม่แบบฟอร์ม');
    const fields = await templateFields(templateId);

    // สรุปทุกฟอร์ม: กี่หน่วย พร้อมขายกี่หน่วย แถวไหนขาดอะไร
    const built = data.forms.map((f, i) => ({
      form: f,
      form_no: i + 1,
      ...buildUnits(fields, f as StockForm, data.receipt.customer_note),
    }));
    const summary = {
      forms: built.length,
      units: built.reduce((n, b) => n + b.units.length, 0),
      ready: built.reduce((n, b) => n + b.units.filter((u) => u.ready).length, 0),
      draft: built.reduce((n, b) => n + b.units.filter((u) => !u.ready).length, 0),
      problems: built.flatMap((b) =>
        [
          ...b.problems,
          ...b.units
            .filter((u) => u.missing.length)
            .map((u) => `${u.slot ? `จอ ${u.slot}` : 'ไม่มีหมายเลขจอ'}: ขาด ${u.missing.join(', ')}`),
        ].map((message) => ({ form_no: b.form_no, message })),
      ),
    };
    const duplicates = await findDuplicates(data.variant_id, fields, built);
    if (data.dry_run) return { dry_run: true, summary: { ...summary, duplicates } };
    if (!data.allow_duplicates && duplicates.length)
      throw new AppError(409, 'duplicate_stock', `พบรายการซ้ำ ${duplicates.length} รายการ กรุณาตรวจสรุปก่อนบันทึก`, {
        duplicates,
      });

    if (!v.form_template_id)
      // ลงของครั้งแรก: จำแบบฟอร์มไว้กับแพ็กเกจ (ต้องมีสิทธิ์ products.manage) + ย้ายของเดิมเข้าตารางใหม่
      await this.saveVariantSetup(actor, v.id, {
        form_template_id: templateId,
        rule_set_ids: (await rulesFor(v.rule_set_ids)).map((r) => r.id),
        // มีช่องวันหมดอายุ → ลูกค้าใช้ได้ถึงวันที่กรอกต่อบัญชี
        expiry_mode: fields.some((f) => f.audience === 'stock' && f.kind === 'expires_at') ? 'fixed' : v.expiry_mode,
        claim_days: v.claim_days,
      });
    // ของเดิมที่เคยติดอยู่ในตะกร้าแล้วถูกปล่อยกลับมาทีหลัง → เก็บเข้าตารางใหม่ด้วย
    else await adoptOldStock(v.id, a.userId);

    const sets = built.map((b) => ({
      client_key: b.form.client_key,
      form_no: b.form_no,
      fields,
      data_ciphertext: encryptSecret(
        JSON.stringify({ values: b.form.values, slots: b.form.slots, pins: b.form.pins, note: b.form.note }),
        key(),
      ),
      expires_at: b.expiresAt?.toISOString() ?? null,
      units: encryptUnits(b.units),
    }));
    const saved = unwrap(
      await db().rpc('premium_save_stock', {
        p_actor: a.userId,
        p_variant: data.variant_id,
        p_receipt: data.receipt,
        p_sets: sets,
      }),
    ) as Record<string, unknown>;
    if (sets.length > 1) await keepFormOrder(String(saved.receipt_id));
    logger.info('premium.stock_saved', { actor: a.userId, variant: data.variant_id, ...saved });
    // เติมของแล้ว → ส่งให้รายการที่จ่ายแล้วแต่ของไม่พอ (จ่ายตรง QR/บัตร) ทันที ตามลำดับเวลาจ่าย
    const fulfilled = await fulfilWaiting(data.variant_id);
    return { dry_run: false, summary: { ...summary, duplicates }, saved, fulfilled };
  },

  /** รอบรับเข้าของแพ็กเกจ (ใช้กรอง + คัดลอกรอบรับเข้า) */
  async receipts(actor: Actor | null, variantId: string) {
    requirePermission(actor, 'inventory.manage');
    if (!UUID.test(variantId)) throw errors.badRequest('เลือกแพ็กเกจ');
    const rows = unwrap(
      await db()
        .from('stock_receipts')
        .select('id, received_at, source, cost_satang, note, customer_note, created_at, sets:stock_sets(id, form_no, data_ciphertext)')
        .eq('variant_id', variantId)
        .order('created_at', { ascending: false })
        .limit(100),
    ) as {
      id: string;
      sets: { id: string; form_no: number; data_ciphertext: string }[];
      [k: string]: unknown;
    }[];
    // คัดลอกรอบรับเข้า: ส่งเฉพาะโครง (จอที่ติ๊ก + ช่องที่ไม่ใช่ความลับ) ไม่ส่งรหัสผ่าน PIN โค้ด ลิงก์
    const v = await variantById(variantId);
    const fields = await templateFields(v.form_template_id);
    return rows.map(({ sets, ...r }) => ({
      ...r,
      forms: sets.sort((x, y) => x.form_no - y.form_no).map((s) => {
        const d = JSON.parse(decryptSecret(s.data_ciphertext, key())) as StockForm;
        return {
          slots: d.slots,
          note: d.note,
          values: Object.fromEntries(
            Object.entries(d.values).filter(([k]) => {
              const f = fields.find((x) => x.key === k);
              return f && !isSecretKind(f.kind) && !isDateKind(f.kind);
            }),
          ),
        };
      }),
    }));
  },

  /** รายการหน่วยรายจอ + กรองตาม รอบรับเข้า / สถานะ / วันหมดอายุ */
  async units(
    actor: Actor | null,
    q: { variant?: string; receipt?: string; status?: string; expires_before?: string },
  ) {
    requirePermission(actor, 'inventory.manage');
    if (!q.variant || !UUID.test(q.variant)) throw errors.badRequest('เลือกแพ็กเกจ');
    let sets = db()
      .from('stock_sets')
      .select('id, form_no, status, expires_at, receipt_id, created_at, receipt:stock_receipts(received_at, source)')
      .eq('variant_id', q.variant);
    if (q.receipt) sets = sets.eq('receipt_id', q.receipt);
    if (q.expires_before) sets = sets.lte('expires_at', q.expires_before);
    const setRows = unwrap(await sets.order('created_at', { ascending: false }).limit(500)) as {
      id: string;
      [k: string]: unknown;
    }[];
    if (!setRows.length) return { sets: [], counts: {} };
    let units = db()
      .from('inventory')
      .select('id, set_id, slot, status, missing_fields, account_expires_at, delivered_at, delivered_order_item_id, created_at')
      .in('set_id', setRows.map((s) => s.id));
    if (q.status) units = units.eq('status', q.status);
    const unitRows = unwrap(await units.order('slot', { ascending: true }).limit(5000)) as {
      set_id: string;
      status: string;
    }[];
    const counts: Record<string, number> = {};
    for (const u of unitRows) counts[u.status] = (counts[u.status] ?? 0) + 1;
    return {
      counts,
      sets: setRows
        .map((s) => ({ ...s, units: unitRows.filter((u) => u.set_id === s.id) }))
        .filter((s) => !q.status || s.units.length),
    };
  },

  /** ข้อมูลชุด (ค่าที่กรอก) สำหรับแก้ไข — แอดมิน inventory.manage เท่านั้น */
  async set(actor: Actor | null, setId: string) {
    const a = requirePermission(actor, 'inventory.manage');
    const s = unwrap(
      await db().from('stock_sets').select('id, variant_id, form_no, fields, data_ciphertext, status, expires_at').eq('id', setId).maybeSingle(),
      'ชุดสต๊อก',
    ) as { data_ciphertext: string; [k: string]: unknown };
    const { data: events } = await db()
      .from('inventory_events')
      .select('id, inventory_id, kind, note, order_id, created_at')
      .eq('set_id', setId)
      .order('created_at', { ascending: false })
      .limit(200);
    logger.info('premium.set_viewed', { actor: a.userId, set: setId });
    const { data_ciphertext, ...rest } = s;
    return { ...rest, data: JSON.parse(decryptSecret(data_ciphertext, key())), events: events ?? [] };
  },

  /** แก้ข้อมูลชุด: เข้ารหัสใหม่เฉพาะหน่วยที่ยังไม่ขาย (ร่าง ↔ พร้อมขายตามความครบ · พักไว้คงพัก) */
  async updateSet(actor: Actor | null, setId: string, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = setUpdateInput.parse(input);
    const s = unwrap(
      await db().from('stock_sets').select('id, receipt_id, fields, data_ciphertext, status, receipt:stock_receipts(customer_note)').eq('id', setId).maybeSingle(),
      'ชุดสต๊อก',
    ) as unknown as {
      fields: TemplateField[];
      data_ciphertext: string;
      status: string;
      receipt: { customer_note: string | null };
    };
    const old = JSON.parse(decryptSecret(s.data_ciphertext, key())) as StockForm;
    const form: StockForm = {
      slots: old.slots,
      values: data.values,
      pins: data.pins,
      note: data.note ?? old.note,
    };
    const built = buildUnits(s.fields, form, s.receipt?.customer_note);
    const { data: units } = await db()
      .from('inventory')
      .select('id, slot, status')
      .eq('set_id', setId);
    let changed = 0;
    for (const u of (units ?? []) as { id: string; slot: number | null; status: string }[]) {
      if (!['draft', 'available', 'paused'].includes(u.status)) continue; // ขายแล้ว/รอตรวจ ไม่แตะ
      const b = built.units.find((x) => x.slot === u.slot);
      if (!b) continue;
      const status = u.status === 'paused' ? 'paused' : b.ready ? 'available' : 'draft';
      await db()
        .from('inventory')
        .update({
          secret_ciphertext: encryptSecret(JSON.stringify(b.payload), key()),
          status,
          missing_fields: b.missing,
        })
        .eq('id', u.id);
      await db().from('inventory_events').insert({ inventory_id: u.id, set_id: setId, kind: 'edited', actor_id: a.userId });
      changed++;
    }
    await db()
      .from('stock_sets')
      .update({
        data_ciphertext: encryptSecret(JSON.stringify(form), key()),
        expires_at: built.expiresAt?.toISOString() ?? null,
      })
      .eq('id', setId);
    logger.info('premium.set_updated', { actor: a.userId, set: setId, changed });
    return { changed };
  },

  /** พักขาย/เปิดขายทั้งชุด + ออเดอร์ที่เคยได้หน่วยจากชุดนี้ (ไว้ตามแจ้งลูกค้า) */
  async pauseSet(actor: Actor | null, setId: string, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = setPauseInput.parse(input);
    unwrap(
      await db().from('stock_sets').update({ status: data.paused ? 'paused' : 'active' }).eq('id', setId).select('id'),
    );
    const from = data.paused ? 'available' : 'paused';
    const to = data.paused ? 'paused' : 'available';
    const moved = unwrap(
      await db().from('inventory').update({ status: to }).eq('set_id', setId).eq('status', from).select('id'),
    ) as { id: string }[];
    if (moved.length)
      await db().from('inventory_events').insert(
        moved.map((u) => ({
          inventory_id: u.id,
          set_id: setId,
          kind: data.paused ? 'paused' : 'resumed',
          note: data.note ?? null,
          actor_id: a.userId,
        })),
      );
    logger.info('premium.set_paused', { actor: a.userId, set: setId, paused: data.paused, units: moved.length });
    return { units: moved.length, affected_orders: await this.affectedOrders(setId) };
  },

  /** แจ้งลูกค้าทุกคนที่เคยได้หน่วยจากชุดนี้ (แจ้งเตือนในเว็บ ลิงก์ไปออเดอร์) — ข้อความไม่ใส่ค่าความลับ */
  async notifySet(actor: Actor | null, setId: string, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = setNotifyInput.parse(input);
    const { data: units } = await db()
      .from('inventory')
      .select('id, delivered_order_item_id')
      .eq('set_id', setId)
      .not('delivered_order_item_id', 'is', null);
    const rows = (units ?? []) as { id: string; delivered_order_item_id: string }[];
    if (!rows.length) return { notified: 0 };
    const { data: items } = await db()
      .from('order_items')
      .select('id, order:orders(id, user_id)')
      .in('id', [...new Set(rows.map((r) => r.delivered_order_item_id))]);
    // 1 ออเดอร์ = 1 แจ้งเตือน (ลูกค้าที่ซื้อหลายจอในชุดเดียวกันไม่ได้หลายข้อความ)
    const orders = new Map<string, string>();
    for (const it of (items ?? []) as unknown as { order: { id: string; user_id: string | null } }[])
      if (it.order?.user_id) orders.set(it.order.id, it.order.user_id);
    if (orders.size)
      unwrap(
        await db()
          .from('notifications')
          .insert(
            [...orders].map(([orderId, userId]) => ({
              user_id: userId,
              type: 'order',
              title: data.title,
              body: data.message,
              link: `/account/orders/${orderId}`,
            })),
          )
          .select('id'),
      );
    await db()
      .from('inventory_events')
      .insert(rows.map((r) => ({ inventory_id: r.id, set_id: setId, kind: 'notified', note: data.title, actor_id: a.userId })));
    logger.info('premium.set_notified', { actor: a.userId, set: setId, orders: orders.size });
    return { notified: orders.size };
  },

  async affectedOrders(setId: string) {
    const { data } = await db()
      .from('inventory')
      .select('slot, delivered_order_item_id')
      .eq('set_id', setId)
      .not('delivered_order_item_id', 'is', null);
    const sold = (data ?? []) as { slot: number | null; delivered_order_item_id: string }[];
    if (!sold.length) return [];
    const { data: items } = await db()
      .from('order_items')
      .select('id, order:orders(id, order_no, email, status, paid_at)')
      .in('id', sold.map((s) => s.delivered_order_item_id));
    const byItem = new Map(
      ((items ?? []) as unknown as {
        id: string;
        order: { id: string; order_no: string; email: string; status: string; paid_at: string };
      }[]).map((i) => [i.id, i.order]),
    );
    return sold.map((s) => ({ slot: s.slot, ...byItem.get(s.delivered_order_item_id) }));
  },

  /** คัดลอกสินค้าเป็นฉบับร่าง (แพ็กเกจ + ราคา + แม่แบบ + กฎ) — ไม่คัดลอกสต๊อก/รูป */
  async copyProduct(actor: Actor | null, productId: string) {
    const a = requirePermission(actor, 'products.manage');
    const p = unwrap(
      await db().from('products').select('category_id, slug, name, short_description, description, kind, requires_uid').eq('id', productId).maybeSingle(),
      'สินค้า',
    ) as Record<string, unknown> & { slug: string; name: string };
    const suffix = Math.random().toString(36).slice(2, 6);
    const created = unwrap(
      await db()
        .from('products')
        .insert({ ...p, slug: `${p.slug}-copy-${suffix}`.slice(0, 80), name: `${p.name} (สำเนา)`.slice(0, 120), status: 'draft' })
        .select('id, slug')
        .single(),
    ) as { id: string; slug: string };
    const variants = unwrap(
      await db()
        .from('product_variants')
        .select('code, name, account_type, duration_days, original_price_satang, sale_price_satang, cost_price_satang, delivery_mode, low_stock_threshold, devices, warranty, warranty_days, renewable, active, sort, sale_type, lead_days_min, lead_days_max, form_template_id, rule_set_ids, expiry_mode, claim_days, reseller_price_satang, reseller_quota, reseller_quota_period, provider_connector_id')
        .eq('product_id', productId)
        .not('code', 'like', `${REMOVED_PREFIX}%`),
    ) as Record<string, unknown>[];
    if (variants.length)
      unwrap(
        await db()
          .from('product_variants')
          .insert(variants.map((v) => ({ ...v, product_id: created.id })))
          .select('id'),
      );
    logger.info('premium.product_copied', { actor: a.userId, from: productId, to: created.id });
    return { ...created, variants: variants.length };
  },

  // ===================================================================
  // หน้าร้าน
  // ===================================================================
  /**
   * GET /premium/products/:id — ข้อมูลก่อนซื้อของแพ็กเกจพรีเมียม (ช่องที่ลูกค้ากรอก + กฎก่อนซื้อ + จำนวนพร้อมขาย)
   *   available = null → แพ็กเกจผูกผู้ให้บริการ (ไม่ใช้สต๊อกร้าน ไม่จำกัดจำนวน)
   *   direct    = ช่องทางจ่ายตรงที่เปิด (ค่าตั้ง premium + ต้องตั้ง Omise ที่ API)
   */
  async productInfo(productId: string) {
    const { data } = await db()
      .from('product_variants')
      .select(VARIANT_COLUMNS + ', active')
      .eq('product_id', productId)
      .eq('active', true)
      .not('form_template_id', 'is', null);
    const variants = (data ?? []) as unknown as Variant[];
    if (!variants.length) return [];
    const [{ data: stock }, direct, waiting] = await Promise.all([
      db().rpc('public_variant_stock', { p_product: productId }),
      directMethods(),
      waitingCounts(variants.map((v) => v.id)),
    ]);
    return Promise.all(
      variants.map(async (v) => {
        const fields = await templateFields(v.form_template_id);
        const rules = await rulesFor(v.rule_set_ids);
        return {
          variant_id: v.id,
          // หน้าร้านใช้ดึงยอดคงเหลือสดซ้ำ (premium-buy.tsx)
          product_id: v.product_id,
          available: v.provider_connector_id
            ? null
            : (((stock ?? []) as { variant_id: string; available: number }[]).find((s) => s.variant_id === v.id)
                ?.available ?? 0),
          // พร้อมส่ง (instant) = ของหมดกดซื้อไม่ได้ · พรีออเดอร์ (preorder) = จ่ายเต็มแล้วรอคิว
          sale_type: (v.sale_type === 'preorder' ? 'preorder' : 'instant') as 'instant' | 'preorder',
          lead_days_min: v.lead_days_min,
          lead_days_max: v.lead_days_max,
          // คิวที่จ่ายแล้วรอของ (หน้าสินค้าแสดง "มีคิวรอ N")
          waiting: waiting.get(v.id) ?? 0,
          expiry_mode: v.expiry_mode,
          duration_days: v.duration_days,
          claim_days: v.claim_days,
          renewable: Boolean(v.renewable && v.duration_days && v.expiry_mode !== 'none' && !v.provider_connector_id),
          direct,
          buyer_fields: fields
            .filter((f) => f.audience === 'buyer')
            .map(({ key, kind, label, required }) => ({ key, kind, label, required })),
          // ลูกค้าจะได้รับช่องอะไรบ้าง (ชื่อช่องเท่านั้น ไม่มีค่าจริง)
          delivers: fields
            .filter((f) => f.audience === 'stock' && f.deliver)
            .map(({ kind, label }) => ({ kind, label })),
          rules: rules.filter(showBefore).map(({ title, body }) => ({ title, body })),
        };
      }),
    );
  },

  /**
   * GET /premium/products/:id/me — ราคาของผู้ซื้อคนนี้ (ตัวแทน = ราคาตัวแทน · ลูกค้า = ราคาปลีก − VIP) + โควตาที่เหลือ
   *   ใช้แสดงราคาในปุ่มซื้อ (premium-buy.tsx) · ราคาจริงคิดใหม่ในฐานข้อมูลตอนซื้อเสมอ
   */
  async myPrices(actor: Actor | null, productId: string) {
    const a = requireActor(actor);
    const { data } = await db()
      .from('product_variants')
      .select('id')
      .eq('product_id', productId)
      .not('form_template_id', 'is', null);
    return Promise.all(
      ((data ?? []) as { id: string }[]).map(async ({ id }) => {
        const [price, quota] = await Promise.all([
          db().rpc('premium_price_for', { p_user: a.userId, p_variant: id }),
          db().rpc('premium_quota_left', { p_user: a.userId, p_variant: id }),
        ]);
        const p = ((unwrap(price) ?? []) as { unit_price: number; tier: string; vip_percent: number }[])[0];
        const unit = Number(p?.unit_price ?? 0);
        return {
          variant_id: id,
          tier: (p?.tier ?? 'retail') as 'retail' | 'reseller',
          unit_price_satang: unit,
          vip_percent: Number(p?.vip_percent ?? 0),
          // ราคาต่อชิ้นหลังส่วนลด VIP
          final_unit_satang: unit - Math.floor((unit * Number(p?.vip_percent ?? 0)) / 100),
          quota_left: quota.data == null ? null : Number(quota.data),
        };
      }),
    );
  },

  /**
   * GET /premium/reseller-prices?ids=a,b — ราคาตัวแทนต่ำสุดของแต่ละสินค้า (โชว์บนการ์ดสินค้า ← client lib/agent-prices.ts)
   *   เฉพาะตัวแทน (role reseller) · คนอื่นได้ {} ราคาตัวแทนไม่หลุดสู่สาธารณะ · ราคาจริงคิดใหม่ตอนซื้อ (premium_price_for)
   */
  async resellerFromPrices(actor: Actor | null, rawIds: unknown): Promise<Record<string, number>> {
    if (!actor?.roles.includes('reseller')) return {};
    const uuid = /^[0-9a-f-]{36}$/i;
    const ids = [...new Set(String(rawIds ?? '').split(','))].filter((id) => uuid.test(id)).slice(0, 60);
    if (!ids.length) return {};
    const { data } = await db()
      .from('product_variants')
      .select('product_id, reseller_price_satang')
      .in('product_id', ids)
      .eq('active', true)
      .not('reseller_price_satang', 'is', null);
    const out: Record<string, number> = {};
    for (const v of (data ?? []) as { product_id: string; reseller_price_satang: number }[]) {
      const price = Number(v.reseller_price_satang);
      const prev = out[v.product_id];
      if (prev === undefined || price < prev) out[v.product_id] = price;
    }
    return out;
  },

  /** POST /premium/buy — ซื้อทันที (ทุกขั้นในฐานข้อมูล buy_now ธุรกรรมเดียว) */
  async buy(actor: Actor | null, input: unknown, ip: string) {
    const a = requireActor(actor);
    const limit = await rateLimit('checkout', a.userId ?? ip);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = buyNowInput.parse(input);
    const { inputs, snapshot } = await prepareBuy(data);

    const { data: res, error } = await db().rpc('buy_now', {
      p_user: a.userId,
      p_email: a.email ?? '',
      p_variant: data.variant_id,
      p_quantity: data.quantity,
      p_idempotency_key: data.idempotency_key,
      p_buyer_inputs: inputs.length ? inputs : null,
      p_snapshot: snapshot,
    });
    const result = await placedOrRetry(a.userId!, data.idempotency_key, res, error);
    const order = await ownOrder(a.userId!, result.order_id);
    if (!result.existing) {
      logger.info('premium.bought', { user: a.userId, order: order.id, variant: data.variant_id, qty: data.quantity });
      // อีเมล/แจ้งเตือน/ขอสิทธิ์จากผู้ให้บริการ: อยู่ในคิว outbox แล้ว (ใส่ในธุรกรรมซื้อ) → ทำทันทีถ้าทำได้ ไม่ได้ก็ให้ cron ลองใหม่
      // ล้มเหลวไม่กระทบเงิน/สต๊อก ลูกค้ายังรับสินค้าผ่านเว็บได้ (premium.outbox.ts)
      await runOrderJobs(order.id);
    }
    return {
      order_id: order.id,
      order_no: order.order_no,
      status: order.status,
      amount_satang: order.amount_satang,
      existing: result.existing,
      // พรีออเดอร์ที่ยังไม่มีของ → คิวที่เท่าไร (ส่งของแล้ว = null)
      queue_position: await queuePosition(order.id),
    };
  },

  /**
   * POST /premium/buy-direct — จ่ายตรง QR พร้อมเพย์ / บัตร (Omise) ไม่ใช้ยอดเงิน
   *   DB premium_place_direct สร้างออเดอร์รอจ่าย (ไม่จอง ไม่ตัดสต๊อก) → สร้างชาร์จ Omise
   *   เงินเข้า (webhook omise → mark_order_paid) = ตัดสต๊อกตอนนั้น · ของไม่พอ = "จ่ายแล้วแต่ของไม่พอ" ในงานค้าง
   */
  async buyDirect(actor: Actor | null, input: unknown, ip: string) {
    const a = requireActor(actor);
    const limit = await rateLimit('checkout', a.userId ?? ip);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = directBuyInput.parse(input);
    const direct = await directMethods();
    if (!direct[data.method]) throw errors.unprocessable('payment_method_invalid', 'ช่องทางนี้ยังไม่เปิดให้ใช้');
    if (data.method === 'card' && !data.card_token) throw errors.unprocessable('card_token', 'กรุณากรอกข้อมูลบัตร');
    const { inputs, snapshot } = await prepareBuy(data);

    const { data: res, error } = await db().rpc('premium_place_direct', {
      p_user: a.userId,
      p_email: a.email ?? '',
      p_variant: data.variant_id,
      p_quantity: data.quantity,
      p_idempotency_key: data.idempotency_key,
      p_method: data.method,
      p_buyer_inputs: inputs.length ? inputs : null,
      p_snapshot: snapshot,
    });
    const result = await placedOrRetry(a.userId!, data.idempotency_key, res, error);
    const order = await ownOrder(a.userId!, result.order_id);
    if (order.status !== 'pending') return { order_id: order.id, order_no: order.order_no, status: order.status, next: { type: 'paid' as const } };

    // กดซ้ำ (key เดิม) = ใช้ชาร์จเดิม
    const { data: pays } = await db()
      .from('payments')
      .select('id, status, qr_url, authorize_uri, expires_at')
      .eq('order_id', order.id)
      .eq('status', 'pending');
    const existing = ((pays ?? []) as { qr_url: string | null; authorize_uri: string | null; expires_at: string | null }[])[0];
    if (existing?.qr_url)
      return { order_id: order.id, order_no: order.order_no, status: order.status, next: { type: 'qr' as const, qr_url: existing.qr_url, expires_at: existing.expires_at } };
    if (existing?.authorize_uri)
      return { order_id: order.id, order_no: order.order_no, status: order.status, next: { type: 'redirect' as const, url: existing.authorize_uri } };

    // Omise กำหนดยอดขั้นต่ำ 20 บาท → ยกเลิกออเดอร์รอจ่ายนี้แล้วแจ้งให้ใช้ยอดเงินแทน
    if (order.amount_satang < 2000) {
      await db().rpc('release_order_stock', { p_order: order.id, p_status: 'cancelled' });
      throw errors.unprocessable('amount_too_low', 'ยอดต่ำกว่า 20 บาท จ่ายตรงไม่ได้ กรุณาซื้อด้วยยอดเงิน');
    }
    try {
      const next = await startDirectCharge(order, data.method, data.card_token);
      logger.info('premium.direct_started', { user: a.userId, order: order.id, method: data.method });
      return { order_id: order.id, order_no: order.order_no, status: next.type === 'paid' ? 'paid' : order.status, next };
    } catch (err) {
      // สร้างชาร์จไม่สำเร็จ = ยกเลิกออเดอร์รอจ่าย (ไม่มีเงินเข้า ไม่มีสต๊อกถูกจอง)
      await db().rpc('release_order_stock', { p_order: order.id, p_status: 'failed' });
      logger.warn('premium.direct_failed', { order: order.id, err: err instanceof Error ? err.message : String(err) });
      throw errors.unprocessable('payment_failed', 'เริ่มการชำระเงินไม่สำเร็จ กรุณาลองใหม่');
    }
  },

  /**
   * POST /premium/units/:id/renew — ต่ออายุจอเดิมด้วยยอดเงิน (DB premium_renew_unit ธุรกรรมเดียว)
   *   ต่อได้เมื่อชุด (บัญชี) ยังใช้ได้ถึงวันใหม่ ไม่งั้นตอบ renew_set_ends → หน้าเว็บเสนอ "ซื้อซ้ำ"
   */
  async renew(actor: Actor | null, unitId: string, input: unknown, ip: string) {
    const a = requireActor(actor);
    const limit = await rateLimit('checkout', a.userId ?? ip);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = renewInput.parse(input);
    if (!UUID.test(unitId)) throw errors.notFound('รายการ');
    const { data: res, error } = await db().rpc('premium_renew_unit', {
      p_user: a.userId,
      p_email: a.email ?? '',
      p_unit: unitId,
      p_idempotency_key: data.idempotency_key,
    });
    const result = await placedOrRetry(a.userId!, data.idempotency_key, res, error);
    const order = await ownOrder(a.userId!, result.order_id);
    if (!result.existing) {
      logger.info('premium.renewed', { user: a.userId, order: order.id, unit: unitId });
      await runOrderJobs(order.id);
    }
    const { data: u } = await db().from('inventory').select('account_expires_at').eq('id', unitId).maybeSingle();
    return {
      order_id: order.id,
      order_no: order.order_no,
      amount_satang: order.amount_satang,
      existing: result.existing,
      account_expires_at: (u as { account_expires_at: string | null } | null)?.account_expires_at ?? null,
    };
  },

  // ===================================================================
  // ระยะ 2: งานค้าง · เคลมรายจอ (แอดมินเปลี่ยน) · อัปเดตหลายรายการ · ส่งแจ้งเตือนใหม่
  // ===================================================================

  /** GET /admin/premium/claims?status= — รายการเคลม + สิทธิ์เดิม/ใหม่ (ไม่มีค่าความลับ) */
  async claims(actor: Actor | null, status = 'pending') {
    requireClaimStaff(actor);
    if (!['pending', 'replaced', 'rejected'].includes(status)) throw errors.badRequest('สถานะไม่ถูกต้อง');
    const rows = unwrap(
      await db()
        .from('premium_claims')
        .select(
          'id, status, reason, admin_note, created_at, decided_at, order_id, unit_id, replacement_unit_id, order:orders(order_no, email), item:order_items(snapshot), unit:inventory!premium_claims_unit_id_fkey(slot, variant_id, set_id), replacement:inventory!premium_claims_replacement_unit_id_fkey(slot)',
        )
        .eq('status', status)
        .order('created_at', { ascending: status === 'pending' })
        .limit(200),
    ) as unknown as ClaimRow[];
    return rows.map((c) => ({
      id: c.id,
      status: c.status,
      reason: c.reason,
      admin_note: c.admin_note,
      created_at: c.created_at,
      decided_at: c.decided_at,
      order_id: c.order_id,
      order_no: c.order?.order_no ?? '',
      email: c.order?.email ?? '',
      product_name: c.item?.snapshot?.product_name ?? '',
      variant_name: c.item?.snapshot?.variant_name ?? '',
      variant_id: c.unit?.variant_id ?? null,
      old_slot: c.unit?.slot ?? null,
      new_slot: c.replacement?.slot ?? null,
    }));
  },

  /** POST /admin/premium/claims/:id/replace — เปลี่ยนเฉพาะหน่วยที่แจ้ง (DB premium_replace_claim) */
  async replaceClaim(actor: Actor | null, claimId: string, input: unknown) {
    const a = requireClaimStaff(actor);
    const data = claimReplaceInput.parse(input);
    if (!UUID.test(claimId)) throw errors.notFound('รายการเคลม');
    const res = unwrap(
      await db().rpc('premium_replace_claim', {
        p_actor: a.userId,
        p_claim: claimId,
        p_unit: data.unit_id ?? null,
        p_note: data.note ?? null,
      }),
    ) as { replacement_id: string; slot: number | null; order_id: string };
    logger.info('premium.claim_replaced', { actor: a.userId, claim: claimId, unit: res.replacement_id });
    return res;
  },

  /** POST /admin/premium/claims/:id/reject — ไม่อนุมัติ หน่วยเดิมกลับมาใช้ได้ (DB premium_reject_claim) */
  async rejectClaim(actor: Actor | null, claimId: string, input: unknown) {
    const a = requireClaimStaff(actor);
    const data = claimRejectInput.parse(input);
    if (!UUID.test(claimId)) throw errors.notFound('รายการเคลม');
    const res = unwrap(
      await db().rpc('premium_reject_claim', { p_actor: a.userId, p_claim: claimId, p_note: data.note }),
    ) as { order_id: string };
    logger.info('premium.claim_rejected', { actor: a.userId, claim: claimId });
    return res;
  },

  /** POST /admin/premium/units/bulk — อัปเดตหลายจอ: เปลี่ยนเฉพาะจอที่สถานะเข้าเงื่อนไข ที่เหลือข้าม */
  async bulkUnits(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = unitsBulkInput.parse(input);
    const ids = [...new Set(data.ids)];
    const [rows, pend] = await Promise.all([
      db().from('inventory').select('id, set_id, status, missing_fields, set:stock_sets(status)').in('id', ids),
      db().from('premium_claims').select('unit_id').in('unit_id', ids).eq('status', 'pending'),
    ]);
    const units = (unwrap(rows) ?? []) as unknown as {
      id: string; set_id: string | null; status: string; missing_fields: string[] | null; set: { status: string } | null;
    }[];
    const pending = new Set(((unwrap(pend) ?? []) as { unit_id: string }[]).map((r) => r.unit_id));
    // จอเดิมที่รอตรวจและไม่มีเคลมค้าง (ถูกเปลี่ยนให้ลูกค้าแล้ว) จัดการต่อได้
    const reviewDone = (u: (typeof units)[number]) => u.status === 'review' && !pending.has(u.id);
    const plan = units.flatMap((u) => {
      switch (data.action) {
        case 'pause':
          return ['available', 'draft'].includes(u.status) ? [{ u, to: 'paused', kind: 'paused', clear: false }] : [];
        case 'resume':
          return u.status === 'paused' || (u.status === 'available' && u.set?.status === 'paused')
            ? [{ u, to: u.missing_fields?.length ? 'draft' : 'available', kind: 'resumed', clear: false }]
            : [];
        case 'reviewed':
          return reviewDone(u) ? [{ u, to: u.missing_fields?.length ? 'draft' : 'available', kind: 'reviewed', clear: true }] : [];
        case 'void':
          return ['available', 'draft', 'paused', 'expired'].includes(u.status) || reviewDone(u)
            ? [{ u, to: 'void', kind: 'voided', clear: false }]
            : [];
      }
    });
    // ชุดที่ถูกพักทั้งชุด (หน้างานค้าง) ต้องกลับมาเปิดด้วย ไม่งั้น buy_now ข้ามทั้งชุดถึงจอจะพร้อมขาย
    const resumed = [...new Set(plan.flatMap((p) => (p.kind === 'resumed' && p.u.set_id ? [p.u.set_id] : [])))];
    if (resumed.length)
      unwrap(await db().from('stock_sets').update({ status: 'active' }).in('id', resumed).eq('status', 'paused').select('id'));
    // อัปเดตทีละกลุ่ม (สถานะปลายทางเดียวกัน) + เช็กสถานะเดิมซ้ำกันแย่งกับการซื้อ
    const groups = new Map<string, typeof plan>();
    for (const p of plan) groups.set(`${p.to}|${p.u.status}|${p.clear}`, [...(groups.get(`${p.to}|${p.u.status}|${p.clear}`) ?? []), p]);
    const changed: typeof plan = [];
    for (const list of groups.values()) {
      const { to, clear, u } = list[0]!;
      const patch: Record<string, unknown> = { status: to };
      if (clear) Object.assign(patch, { delivered_order_item_id: null, delivered_at: null, reserved_order_id: null, account_expires_at: null });
      const done = (unwrap(
        await db().from('inventory').update(patch).in('id', list.map((p) => p.u.id)).eq('status', u.status).select('id'),
      ) ?? []) as { id: string }[];
      const ok = new Set(done.map((d) => d.id));
      changed.push(...list.filter((p) => ok.has(p.u.id)));
    }
    if (changed.length)
      await db().from('inventory_events').insert(
        changed.map((p) => ({ inventory_id: p.u.id, set_id: p.u.set_id, kind: p.kind, note: data.note ?? null, actor_id: a.userId })),
      );
    logger.info('premium.units_bulk', { actor: a.userId, action: data.action, changed: changed.length });
    return { changed: changed.length, skipped: ids.length - changed.length };
  },

  /** POST /admin/premium/outbox/:id/retry — ส่งแจ้งเตือนของออเดอร์เดิมใหม่ (ไม่หักเงิน/ไม่ตัดสต๊อกซ้ำ) */
  async retryOutbox(actor: Actor | null, id: string) {
    const a = requirePermission(actor, 'inventory.manage');
    if (!/^\d{1,18}$/.test(id)) throw errors.notFound('งาน');
    const row = unwrap(
      await db()
        .from('outbox')
        .update({ status: 'pending', attempts: 0, next_at: new Date().toISOString(), last_error: null })
        .eq('id', Number(id))
        .in('status', ['pending', 'failed', 'processing'])
        .select('id, ref_id')
        .maybeSingle(),
      'งาน',
    ) as { id: number; ref_id: string };
    await runOutbox({ ref: row.ref_id, limit: 1 }).catch((err) =>
      logger.warn('premium.outbox_retry_failed', { id, err: String(err) }),
    );
    const after = unwrap(await db().from('outbox').select('status, attempts').eq('id', row.id).maybeSingle()) as {
      status: string;
      attempts: number;
    };
    logger.info('premium.outbox_retried', { actor: a.userId, id, status: after.status });
    return after;
  },

  /**
   * POST /admin/premium/items/:id/fulfil — ส่งรายการที่จ่ายแล้วแต่รอของ/รอผู้ให้บริการ "ตอนนี้"
   *   paid_no_stock = หยิบจากสต๊อก (DB premium_fulfil_waiting) · provider_pending = ขอสิทธิ์จากผู้ให้บริการใหม่
   */
  async fulfilItem(actor: Actor | null, itemId: string) {
    const a = requirePermission(actor, 'orders.manage');
    if (!UUID.test(itemId)) throw errors.notFound('รายการ');
    const it = unwrap(
      await db().from('order_items').select('id, delivery_note, delivered_at').eq('id', itemId).maybeSingle(),
      'รายการ',
    ) as { delivery_note: string | null; delivered_at: string | null };
    if (it.delivered_at) return { delivered: true };
    if (it.delivery_note === 'provider_pending') {
      await db()
        .from('outbox')
        .update({ status: 'pending', attempts: 0, next_at: new Date().toISOString(), last_error: null })
        .eq('kind', 'provider_allocate')
        .eq('ref_id', itemId)
        .neq('status', 'processing');
      await runOutbox({ ref: itemId, limit: 1 }).catch(() => undefined);
    } else if (it.delivery_note === 'paid_no_stock') {
      await fulfilWaiting(null, itemId);
    } else throw errors.conflict('not_waiting', 'รายการนี้ไม่ได้รอส่ง');
    const after = unwrap(await db().from('order_items').select('delivered_at').eq('id', itemId).maybeSingle()) as {
      delivered_at: string | null;
    };
    logger.info('premium.item_fulfil', { actor: a.userId, item: itemId, delivered: Boolean(after.delivered_at) });
    if (!after.delivered_at)
      throw errors.conflict(
        it.delivery_note === 'paid_no_stock' ? 'no_stock' : 'provider_failed',
        it.delivery_note === 'paid_no_stock' ? 'ของยังไม่พอ กรุณาเติมสต๊อกก่อน' : 'ผู้ให้บริการยังออกสิทธิ์ไม่สำเร็จ ดูข้อความผิดพลาดที่งานค้าง',
      );
    return { delivered: true };
  },

  /** POST /admin/premium/items/:id/refund — คืนเงินเป็นยอดเงินให้รายการที่ส่งไม่ได้ (DB premium_refund_item) */
  async refundItem(actor: Actor | null, itemId: string, input: unknown) {
    const a = requirePermission(actor, 'orders.manage');
    const data = itemRefundInput.parse(input);
    if (!UUID.test(itemId)) throw errors.notFound('รายการ');
    const amount = unwrap(
      await db().rpc('premium_refund_item', { p_actor: a.userId, p_item: itemId, p_note: data.note ?? null }),
    ) as number;
    logger.info('premium.item_refunded', { actor: a.userId, item: itemId, amount });
    return { refunded_satang: Number(amount) };
  },

  /**
   * GET /admin/premium/worklist — หน้ารวมงานค้าง 4 หมวด (คำนวณสดทุกครั้ง จัดการเสร็จแล้วหายเอง)
   *   problems = ส่งแจ้งเตือนไม่สำเร็จ / ลองใหม่อยู่ · claims = เคลมรอตรวจ + จอเดิมรอตรวจ
   *   low_stock = จอว่าง ≤ เกณฑ์ · expiring = ชุดหมดอายุใน 7 วัน
   */
  async worklist(actor: Actor | null) {
    requirePermission(actor, 'inventory.manage');
    const now = Date.now();
    const soon = new Date(now + 7 * 86_400_000).toISOString();
    const [outbox, claims, review, variants, overview, sets] = await Promise.all([
      db()
        .from('outbox')
        .select('id, kind, ref_id, status, attempts, last_error, next_at, created_at')
        .or('status.eq.failed,and(status.eq.pending,attempts.gte.1)')
        .order('created_at')
        .limit(100),
      this.claims(actor, 'pending'),
      db()
        .from('inventory')
        .select('id, slot, set_id, variant_id, delivered_at')
        .eq('status', 'review')
        .not('set_id', 'is', null)
        .limit(200),
      db()
        .from('product_variants')
        .select('id, name, low_stock_threshold, product:products!inner(id, name, status)')
        .not('form_template_id', 'is', null)
        .eq('active', true),
      db().rpc('inventory_overview'),
      db()
        .from('stock_sets')
        .select('id, form_no, expires_at, variant_id, units:inventory(status)')
        .eq('status', 'active')
        .gt('expires_at', new Date(now).toISOString())
        .lte('expires_at', soon)
        .order('expires_at')
        .limit(100),
    ]);
    const vRows = (unwrap(variants) ?? []) as unknown as {
      id: string;
      name: string;
      low_stock_threshold: number;
      product: { id: string; name: string; status: string };
    }[];
    const vName = new Map(vRows.map((v) => [v.id, `${v.product.name} · ${v.name}`]));
    const avail = new Map(
      ((overview.data ?? []) as { variant_id: string; available: number | null }[]).map((r) => [r.variant_id, Number(r.available ?? 0)]),
    );

    const obRows = (unwrap(outbox) ?? []) as { id: number; kind: string; ref_id: string; status: string; attempts: number; last_error: string | null; next_at: string; created_at: string }[];
    // งานคิวอ้างถึง: ออเดอร์ (order_paid) · รายการ (provider_allocate) · จอ (unit_expiring) · Telegram (ไม่มีออเดอร์)
    const orderOf = new Map<string, { id: string; order_no: string }>();
    if (obRows.length) {
      const refs = [...new Set(obRows.map((o) => o.ref_id))];
      const [byOrder, byItem, byUnit] = await Promise.all([
        db().from('orders').select('id, order_no').in('id', refs),
        db().from('order_items').select('id, order:orders(id, order_no)').in('id', refs),
        db().from('inventory').select('id, item:order_items!inventory_delivered_item_fk(order:orders(id, order_no))').in('id', refs),
      ]);
      for (const o of (byOrder.data ?? []) as { id: string; order_no: string }[]) orderOf.set(o.id, o);
      for (const i of (byItem.data ?? []) as unknown as { id: string; order: { id: string; order_no: string } | null }[])
        if (i.order) orderOf.set(i.id, i.order);
      for (const u of (byUnit.data ?? []) as unknown as { id: string; item: { order: { id: string; order_no: string } | null } | null }[])
        if (u.item?.order) orderOf.set(u.id, u.item.order);
    }
    const waiting = await waitingItems();
    const { data: pend } = await db().from('premium_claims').select('unit_id').eq('status', 'pending');
    const pendingIds = new Set(((pend ?? []) as { unit_id: string }[]).map((p) => p.unit_id));

    return {
      problems: obRows.map((o) => ({
        id: String(o.id),
        kind: o.kind,
        order_id: orderOf.get(o.ref_id)?.id ?? null,
        order_no: orderOf.get(o.ref_id)?.order_no ?? '',
        status: o.status,
        attempts: o.attempts,
        // ข้อความผิดพลาดจากผู้ส่งอีเมล (ไม่มีค่าความลับ) ตัดให้สั้น
        error: o.last_error ? o.last_error.slice(0, 160) : null,
        next_at: o.status === 'pending' ? o.next_at : null,
        created_at: o.created_at,
      })),
      claims,
      // ระยะ 3: จ่ายแล้วแต่ยังส่งไม่ได้ (ของไม่พอหลังเงินเข้า / รอผู้ให้บริการ) → ส่งตอนนี้ หรือคืนเป็นยอดเงิน
      waiting,
      // จอเดิมที่เปลี่ยนให้ลูกค้าแล้ว รอแอดมินตรวจว่าจะขายต่อหรือยกเลิก (ใช้ "อัปเดตหลายรายการ")
      review_units: ((unwrap(review) ?? []) as { id: string; slot: number | null; set_id: string; variant_id: string; delivered_at: string | null }[])
        .filter((u) => !pendingIds.has(u.id))
        .map((u) => ({ id: u.id, slot: u.slot, set_id: u.set_id, variant_id: u.variant_id, name: vName.get(u.variant_id) ?? '' })),
      low_stock: vRows
        .filter((v) => ['active', 'out_of_stock'].includes(v.product.status))
        .map((v) => ({ variant_id: v.id, product_id: v.product.id, name: vName.get(v.id)!, available: avail.get(v.id) ?? 0, threshold: v.low_stock_threshold }))
        .filter((v) => v.available <= v.threshold)
        .sort((x, y) => x.available - y.available),
      expiring: ((unwrap(sets) ?? []) as unknown as { id: string; form_no: number; expires_at: string; variant_id: string; units: { status: string }[] }[]).map((s) => ({
        set_id: s.id,
        form_no: s.form_no,
        expires_at: s.expires_at,
        variant_id: s.variant_id,
        name: vName.get(s.variant_id) ?? '',
        available: s.units.filter((u) => u.status === 'available').length,
        sold: s.units.filter((u) => u.status === 'delivered').length,
      })),
    };
  },

  /** POST /premium/units/:id/claim — แจ้งเคลม: หน่วยเดิมรอตรวจ + เปิดเรื่องให้แอดมินเปลี่ยน (DB premium_claim_unit) */
  async claim(actor: Actor | null, unitId: string, input: unknown, ip: string) {
    const a = requireActor(actor);
    const limit = await rateLimit('write', a.userId ?? ip);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = unitClaimInput.parse(input);
    if (!UUID.test(unitId)) throw errors.notFound('รายการ');
    const res = unwrap(
      await db().rpc('premium_claim_unit', { p_user: a.userId, p_unit: unitId, p_reason: data.reason }),
    ) as { ticket_no: string; replaced: boolean; replacement_id: string | null; order_id: string };
    logger.info('premium.claimed', { user: a.userId, unit: unitId, replaced: res.replaced });
    return { ticket_no: res.ticket_no, replaced: res.replaced, order_id: res.order_id };
  },

  /** GET /premium/orders/:id/delivery — ข้อมูลรับสินค้าทั้งออเดอร์ (เจ้าของ หรือแอดมิน orders.manage) */
  async delivery(actor: Actor | null, orderId: string) {
    const a = requireActor(actor);
    const order = unwrap(
      await db().from('orders').select('id, order_no, user_id, status, paid_at, created_at, amount_satang').eq('id', orderId).maybeSingle(),
      'คำสั่งซื้อ',
    ) as { id: string; order_no: string; user_id: string | null; status: string; paid_at: string | null };
    const isOwner = order.user_id === a.userId;
    if (!isOwner && !a.permissions.has('orders.manage')) throw errors.notFound('คำสั่งซื้อ');
    if (!isOwner) logger.info('premium.delivery_by_staff', { actor: a.userId, order: orderId });
    const items = unwrap(
      await db()
        .from('order_items')
        .select('id, quantity, unit_price_satang, snapshot, buyer_inputs, delivered_at, delivery_note, variant_id, renews_unit_id')
        .eq('order_id', orderId)
        .not('snapshot', 'is', null),
    ) as {
      id: string;
      variant_id: string;
      delivery_note: string | null;
      renews_unit_id: string | null;
      quantity: number;
      unit_price_satang: number;
      delivered_at: string | null;
      buyer_inputs: { label: string; value: string }[] | null;
      snapshot: {
        product_name: string;
        variant_name: string;
        claim_days: number | null;
        claim_replacement_limit?: number | null;
        invite_accept_hours?: number | null;
        renew_until?: string;
        renew_slot?: number | null;
        rules: { title: string; body: string; phase: string; version: number }[];
        display: { key: string; kind: string; label: string; secret: boolean }[];
      };
    }[];
    const delivered = ['delivered', 'processing', 'paid'].includes(order.status);
    // ระยะ 3: ต่ออายุ/ซื้อซ้ำ (เฉพาะเจ้าของ) → ข้อมูลแพ็กเกจ + ราคาของผู้ซื้อคนนี้
    const renewCtx = isOwner ? await renewContext(a.userId!, [...new Set(items.map((i) => i.variant_id))]) : new Map();
    return {
      order_id: order.id,
      order_no: order.order_no,
      status: order.status,
      paid_at: order.paid_at,
      items: await Promise.all(
        items.map(async (it) => {
          const { data: units } = delivered
            ? await db()
                .from('inventory')
                .select('id, slot, status, secret_ciphertext, account_expires_at, set_id, delivered_at')
                .eq('delivered_order_item_id', it.id)
                .in('status', ['delivered', 'review'])
                .order('slot', { ascending: true })
                .order('created_at')
            : { data: [] };
          // ประวัติเคลมของรายการนี้: สิทธิ์เดิม (จอ) → สิทธิ์ใหม่ (จอ) · ไม่มีค่าความลับ
          const { data: claimRows } = await db()
            .from('premium_claims')
            .select(
              'id, status, reason, admin_note, created_at, decided_at, unit_id, replacement_unit_id, unit:inventory!premium_claims_unit_id_fkey(slot), replacement:inventory!premium_claims_replacement_unit_id_fkey(slot)',
            )
            .eq('order_item_id', it.id)
            .order('created_at');
          const claims = (claimRows ?? []) as unknown as {
            status: string;
            reason: string;
            admin_note: string | null;
            created_at: string;
            decided_at: string | null;
            unit_id: string;
            replacement_unit_id: string | null;
            unit: { slot: number | null } | null;
            replacement: { slot: number | null } | null;
          }[];
          // จอเดิมที่เปลี่ยนแล้ว = ไม่แสดงเป็นชิ้นที่ใช้งาน (อยู่ในประวัติแทน)
          const replacedOld = new Set(claims.filter((c) => c.status === 'replaced').map((c) => c.unit_id));
          const replacements = new Set(claims.map((c) => c.replacement_unit_id).filter(Boolean));
          const priorClaims = new Map(claims.filter(c => c.status === 'replaced' && c.replacement_unit_id)
            .map(c => [c.replacement_unit_id!, c.unit_id]));
          const secretKeys = new Set(it.snapshot.display.filter((d) => d.secret).map((d) => d.key));
          const rc = renewCtx.get(it.variant_id);
          const setRows = units?.length
            ? ((await db()
                .from('stock_sets')
                .select('id, status, expires_at')
                .in('id', [...new Set((units as { set_id: string | null }[]).map((u) => u.set_id).filter(Boolean))])).data ?? [])
            : [];
          const setOf = new Map((setRows as { id: string; status: string; expires_at: string | null }[]).map((x) => [x.id, x]));
          // หน่วยที่ใช้งานได้ก่อน · หน่วยที่แจ้งเคลมแล้ว (review) ไว้ท้าย ไม่แสดงค่าเดิม
          const shown = (
            (units ?? []) as { id: string; slot: number | null; status: string; secret_ciphertext: string; account_expires_at: string | null; set_id: string | null; delivered_at: string | null }[]
          )
            .filter((u) => !replacedOld.has(u.id))
            .sort((x, y) => Number(x.status === 'review') - Number(y.status === 'review'))
            .map((u, n) => {
              const review = u.status === 'review';
              const p = review
                ? { fields: [] as { key?: string; kind?: string; label: string; value: string }[] }
                : premiumUnitPayload.parse(JSON.parse(decryptSecret(u.secret_ciphertext, key())));
              const seenClaims = new Set<string>();
              let current = u.id;
              while (priorClaims.has(current) && !seenClaims.has(current)) {
                seenClaims.add(current);
                current = priorClaims.get(current)!;
              }
              const actualExpiry = Date.parse(p.fields.find(f => f.kind === 'link_expires_at')?.value ?? '');
              const acceptBy = it.snapshot.invite_accept_hours && u.delivered_at && p.fields.some(f => f.kind === 'invite_link')
                ? Date.parse(u.delivered_at) + it.snapshot.invite_accept_hours * 3_600_000 : null;
              return {
                unit_id: u.id,
                no: n + 1,
                slot: u.slot,
                under_review: review,
                // ชิ้นที่ทีมงานส่งแทนชิ้นที่แจ้งเคลม
                replacement: replacements.has(u.id),
                claim_limit_reached: it.snapshot.claim_replacement_limit != null && seenClaims.size >= it.snapshot.claim_replacement_limit,
                invite_accept_by: acceptBy === null ? null : new Date(Number.isFinite(actualExpiry) ? Math.min(acceptBy, actualExpiry) : acceptBy).toISOString(),
                account_expires_at: u.account_expires_at,
                renew: review ? null : renewOption(rc, u, u.set_id ? setOf.get(u.set_id) : undefined),
                fields: p.fields.map((f) => ({
                  key: f.key ?? '',
                  kind: f.kind ?? 'text',
                  label: f.label,
                  value: f.value,
                  secret: secretKeys.has(f.key ?? '') || isSecretKind(f.kind ?? ''),
                })),
              };
            });
          const usable = shown.filter((u) => !u.under_review);
          const ownRules = usable.length > 0 && usable.every((u) => u.fields.some((f) => f.key === USAGE_RULE_KEY));
          return {
            order_item_id: it.id,
            // รอส่ง: paid_no_stock (จ่ายตรงแล้วของไม่พอ) · provider_pending (รอผู้ให้บริการ) · refunded (คืนเงินแล้ว)
            waiting: it.delivered_at ? null : (it.delivery_note as 'paid_no_stock' | 'provider_pending' | 'refunded' | null),
            // พรีออเดอร์/รอของ: คิวที่เท่าไร (1 = คนถัดไปที่จะได้)
            queue_position:
              !it.delivered_at && it.delivery_note === 'paid_no_stock' ? await itemQueuePosition(it.id) : null,
            // รายการต่ออายุ: จอไหน ถึงวันไหน (ข้อมูลรับสินค้าอยู่ที่ออเดอร์เดิม)
            renewal: it.renews_unit_id ? { slot: it.snapshot.renew_slot ?? null, until: it.snapshot.renew_until ?? null } : null,
            // ซื้อซ้ำ → หน้าสินค้า (สินค้ายังเปิดขาย)
            buy_again_href: rc?.slug ? `/products/${rc.slug}` : null,
            product_name: it.snapshot.product_name,
            variant_name: it.snapshot.variant_name,
            quantity: it.quantity,
            unit_price_satang: it.unit_price_satang,
            buyer_inputs: it.buyer_inputs ?? [],
            // ช่วงเคลม: นับจากเวลาชำระสำเร็จ
            claim_until:
              it.snapshot.claim_days && order.paid_at
                ? new Date(new Date(order.paid_at).getTime() + it.snapshot.claim_days * 86_400_000).toISOString()
                : null,
            // ทุกจอที่ได้มีกฎของตัวเอง (หมายเหตุตอนลงสต๊อก) → ใช้แทนกฎของแพ็กเกจ
            rules: ownRules ? [] : it.snapshot.rules.filter((r) => r.phase === 'after' || r.phase === 'both'),
            claims: claims.map((c) => ({
              status: c.status,
              reason: c.reason,
              admin_note: c.admin_note,
              created_at: c.created_at,
              decided_at: c.decided_at,
              old_slot: c.unit?.slot ?? null,
              new_slot: c.replacement?.slot ?? null,
            })),
            // แจ้งเคลมได้ถึงเมื่อไร (ปุ่มแจ้งเคลมในการ์ด)
            can_claim: Boolean(
              it.snapshot.claim_days && order.paid_at &&
                new Date(order.paid_at).getTime() + it.snapshot.claim_days * 86_400_000 > Date.now(),
            ),
            units: shown,
          };
        }),
      ),
    };
  },
};

/** รายชื่อชนิดช่อง (หน้าเว็บใช้สร้างตัวเลือก) */
export const premiumKinds = () =>
  Object.entries(FIELD_KINDS).map(([kind, v]) => ({ kind, ...v }));
