import { createHmac, randomBytes } from 'node:crypto';

import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret, encryptSecret } from '../../shared/security/services/crypto.service';

import { FIELD_KINDS } from './dtos/premium.dto';

/**
 * ตัวเชื่อมผู้ให้บริการแบบ HTTP ทั่วไป (ระยะ 3 · ตาราง provider_connectors)
 *   ขายแพ็กเกจที่ผูกตัวเชื่อม → mark_order_paid ตั้งรายการเป็น provider_pending + ใส่คิว 'provider_allocate'
 *   → คิว outbox เรียก allocateFromProvider() → POST ไปที่ endpoint ของผู้ให้บริการ → ได้โค้ด/ลิงก์ → เข้ารหัสเก็บ
 *   → DB premium_provider_deliver ส่งมอบให้ลูกค้า (ทำซ้ำได้ ส่งแล้วไม่ส่งซ้ำ)
 *
 * สัญญากับผู้ให้บริการ (เขียนไว้ใน README.md):
 *   คำขอ  POST <endpoint_url>  JSON { request_id, order_no, product, variant, quantity, buyer_inputs[] }
 *         หัว X-Varinz-Signature = hex(HMAC-SHA256(body, คีย์ลับ)) · request_id เดิมทุกครั้งที่ลองใหม่ (ผู้ให้บริการกันออกซ้ำได้)
 *   ตอบ   { items: [{ fields: [{ label, value, kind? }], expires_at? }] }  หรือแบบย่อ { codes: ["..."] }
 *   ทดลอง (test_mode) = ไม่เรียกจริง สร้างโค้ดตัวอย่าง TEST-xxxx ให้
 * ค่าที่ได้ (โค้ด ลิงก์ รหัสผ่าน) ไม่ลง log และเก็บแบบเข้ารหัส INVENTORY_ENCRYPTION_KEY เท่านั้น
 */

const key = () => requireEnv('INVENTORY_ENCRYPTION_KEY');

// ---------------------------------------------------------------------------
// รูปแบบข้อมูล
// ---------------------------------------------------------------------------
export const connectorInput = z.object({
  name: z.string().trim().min(1).max(80),
  // เรียกออกไปภายนอกด้วย https เท่านั้น (กันส่งข้อมูลลูกค้าแบบไม่เข้ารหัส)
  endpoint_url: z.url().max(500).refine((u) => u.startsWith('https://'), 'ต้องเป็น https://'),
  // ว่าง = คงคีย์เดิม (ตอนแก้ไข) · ไม่ส่งคีย์กลับไปหน้าเว็บ
  secret: z.string().max(500).optional(),
  test_mode: z.boolean().default(true),
  active: z.boolean().default(true),
});

const providerField = z.object({
  label: z.string().trim().min(1).max(80),
  value: z.string().max(2000),
  kind: z.string().max(30).optional(),
});
const providerResponse = z.union([
  z.object({
    items: z
      .array(z.object({ fields: z.array(providerField).min(1).max(20), expires_at: z.string().optional() }))
      .min(1),
  }),
  z.object({ codes: z.array(z.string().min(1).max(2000)).min(1) }),
]);

type Connector = {
  id: string;
  name: string;
  endpoint_url: string;
  secret_ciphertext: string | null;
  test_mode: boolean;
  active: boolean;
};

/** คำขอที่ส่งไปผู้ให้บริการ + ลายเซ็น (แยกไว้ให้เทสต์ตรวจได้) */
export function signBody(body: string, secret: string) {
  return createHmac('sha256', secret).update(body).digest('hex');
}

// ---------------------------------------------------------------------------
// งานคิว: ขอสิทธิ์ให้รายการที่จ่ายแล้ว (โยนข้อผิดพลาด = คิวลองใหม่ 2/4/8/16 นาที)
// ---------------------------------------------------------------------------
export async function allocateFromProvider(itemId: string, opts: { fetch?: typeof fetch } = {}) {
  const { data } = await db()
    .from('order_items')
    .select(
      'id, quantity, delivery_note, delivered_at, buyer_inputs, snapshot, variant:product_variants(provider_connector_id), order:orders(order_no, status)',
    )
    .eq('id', itemId)
    .maybeSingle();
  const it = data as unknown as {
    id: string;
    quantity: number;
    delivery_note: string | null;
    delivered_at: string | null;
    buyer_inputs: { label: string; value: string }[] | null;
    snapshot: { product_name?: string; variant_name?: string } | null;
    variant: { provider_connector_id: string | null } | null;
    order: { order_no: string; status: string } | null;
  } | null;
  // ส่งแล้ว / คืนเงินแล้ว / ไม่ได้รอผู้ให้บริการ = จบงานเงียบๆ
  if (!it || it.delivered_at || it.delivery_note !== 'provider_pending') return;
  if (!it.variant?.provider_connector_id) throw new Error('แพ็กเกจนี้ไม่ได้ผูกผู้ให้บริการแล้ว');
  const c = unwrap(
    await db()
      .from('provider_connectors')
      .select('id, name, endpoint_url, secret_ciphertext, test_mode, active')
      .eq('id', it.variant.provider_connector_id)
      .maybeSingle(),
    'ผู้ให้บริการ',
  ) as Connector;
  if (!c.active) throw new Error(`ผู้ให้บริการ ${c.name} ปิดใช้อยู่`);

  let items: { fields: z.infer<typeof providerField>[]; expires_at?: string }[];
  try {
    items = c.test_mode ? testItems(it.quantity) : await callProvider(c, it, opts.fetch ?? fetch);
    if (items.length < it.quantity) throw new Error(`ได้มา ${items.length} จาก ${it.quantity} รายการ`);
  } catch (err) {
    await db()
      .from('provider_connectors')
      .update({ last_error: String(err instanceof Error ? err.message : err).slice(0, 300) })
      .eq('id', c.id);
    throw err;
  }

  // เข้ารหัสในรูปแบบเดียวกับสต๊อก (premiumUnitPayload) → การ์ดรับสินค้าแสดงได้ทันที
  const units = items.slice(0, it.quantity).map((u) => {
    const fields = u.fields.map((f, i) => ({
      key: `p${i + 1}`,
      // ชนิดที่ไม่รู้จัก = โค้ด (ถือเป็นความลับ ซ่อนไว้ก่อนกดดู)
      kind: f.kind && f.kind in FIELD_KINDS ? f.kind : 'code',
      label: f.label,
      value: f.value,
    }));
    const payload = {
      version: 1 as const,
      slot: null,
      fields,
      text: fields.map((f) => `${f.label}: ${f.value}`).join('\n'),
    };
    const expires = u.expires_at && !Number.isNaN(Date.parse(u.expires_at)) ? new Date(u.expires_at).toISOString() : '';
    return { ciphertext: encryptSecret(JSON.stringify(payload), key()), expires_at: expires };
  });
  unwrap(await db().rpc('premium_provider_deliver', { p_item: it.id, p_units: units }));
  await db()
    .from('provider_connectors')
    .update({ last_ok_at: new Date().toISOString(), last_error: null })
    .eq('id', c.id);
  logger.info('premium.provider_allocated', { item: it.id, connector: c.id, units: units.length, test: c.test_mode });
}

/** โหมดทดลอง: โค้ดตัวอย่าง (ไม่เรียกผู้ให้บริการจริง) */
function testItems(n: number) {
  return Array.from({ length: n }, () => ({
    fields: [{ label: 'โค้ดทดลอง', value: `TEST-${randomBytes(4).toString('hex').toUpperCase()}`, kind: 'code' }],
  }));
}

async function callProvider(c: Connector, it: {
  id: string;
  quantity: number;
  buyer_inputs: { label: string; value: string }[] | null;
  snapshot: { product_name?: string; variant_name?: string } | null;
  order: { order_no: string } | null;
}, doFetch: typeof fetch) {
  const body = JSON.stringify({
    request_id: it.id,
    order_no: it.order?.order_no ?? '',
    product: it.snapshot?.product_name ?? '',
    variant: it.snapshot?.variant_name ?? '',
    quantity: it.quantity,
    buyer_inputs: (it.buyer_inputs ?? []).map(({ label, value }) => ({ label, value })),
  });
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Idempotency-Key': it.id };
  if (c.secret_ciphertext) headers['X-Varinz-Signature'] = signBody(body, decryptSecret(c.secret_ciphertext, key()));
  const res = await doFetch(c.endpoint_url, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) throw new Error(`ผู้ให้บริการตอบ ${res.status}`);
  const parsed = providerResponse.safeParse(json);
  if (!parsed.success) throw new Error('ผู้ให้บริการตอบรูปแบบไม่ถูกต้อง');
  return 'codes' in parsed.data
    ? parsed.data.codes.map((code) => ({ fields: [{ label: 'โค้ด', value: code, kind: 'code' }] }))
    : parsed.data.items;
}

// ---------------------------------------------------------------------------
// หลังบ้าน: จัดการตัวเชื่อม (products.manage) — ไม่ส่งคีย์ลับกลับไปหน้าเว็บ
// ---------------------------------------------------------------------------
const view = (c: Connector & { last_ok_at: string | null; last_error: string | null; created_at: string }) => ({
  id: c.id,
  name: c.name,
  endpoint_url: c.endpoint_url,
  has_secret: Boolean(c.secret_ciphertext),
  test_mode: c.test_mode,
  active: c.active,
  last_ok_at: c.last_ok_at,
  last_error: c.last_error,
  created_at: c.created_at,
});
const COLS = 'id, name, endpoint_url, secret_ciphertext, test_mode, active, last_ok_at, last_error, created_at';

export const providerService = {
  /** GET /admin/premium/providers */
  async list(actor: Actor | null) {
    requirePermission(actor, 'products.manage');
    const rows = unwrap(await db().from('provider_connectors').select(COLS).order('created_at')) as Parameters<typeof view>[0][];
    return rows.map(view);
  },

  /** POST /admin/premium/providers · PUT /admin/premium/providers/:id */
  async save(actor: Actor | null, input: unknown, id?: string) {
    const a = requirePermission(actor, 'products.manage');
    const { secret, ...data } = connectorInput.parse(input);
    const row: Record<string, unknown> = { ...data, updated_at: new Date().toISOString() };
    if (secret?.trim()) row.secret_ciphertext = encryptSecret(secret.trim(), key());
    const saved = id
      ? unwrap(await db().from('provider_connectors').update(row).eq('id', id).select(COLS).maybeSingle(), 'ผู้ให้บริการ')
      : unwrap(await db().from('provider_connectors').insert({ ...row, created_by: a.userId }).select(COLS).single());
    const row_ = saved as unknown as Parameters<typeof view>[0];
    logger.info('premium.provider_saved', { actor: a.userId, id: row_.id });
    return view(row_);
  },

  /** DELETE /admin/premium/providers/:id — ลบไม่ได้ถ้าผูกแพ็กเกจอยู่ */
  async remove(actor: Actor | null, id: string) {
    requirePermission(actor, 'products.manage');
    const { count } = await db()
      .from('product_variants')
      .select('id', { count: 'exact', head: true })
      .eq('provider_connector_id', id);
    if (count) throw errors.conflict('provider_in_use', `ผู้ให้บริการนี้ผูกอยู่กับ ${count} แพ็กเกจ`);
    unwrap(await db().from('provider_connectors').delete().eq('id', id).select('id'));
    return { ok: true };
  },
};

