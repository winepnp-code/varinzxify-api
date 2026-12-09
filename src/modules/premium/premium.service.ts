import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import {
  decryptSecret,
  encryptSecret,
} from '../../shared/security/services/crypto.service';

import {
  buyNowInput,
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
  variantSetupInput,
} from './dtos/premium.dto';
import { runOutbox } from './premium.outbox';
import { buildUnits, type StockForm } from './premium.stock';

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
  duration_days: number | null;
  delivery_mode: string;
  sale_type: string;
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
  'id, name, product_id, form_template_id, rule_set_ids, expiry_mode, claim_days, duration_days, delivery_mode, sale_type';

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

function encryptUnits(units: ReturnType<typeof buildUnits>['units']) {
  return units.map((u) => ({
    slot: u.slot,
    ciphertext: encryptSecret(JSON.stringify(u.payload), key()),
    ready: u.ready,
    missing: u.missing,
  }));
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
        .select('id, name, product_id, delivery_mode, sale_type, form_template_id, sale_price_satang, active, product:products(name, status)')
        .order('product_id')
        .order('sort'),
    ) as unknown as {
      id: string;
      name: string;
      product_id: string;
      delivery_mode: string;
      sale_type: string;
      form_template_id: string | null;
      sale_price_satang: number;
      active: boolean;
      product: { name: string; status: string } | null;
    }[];
    const { data: stock } = await db().from('variant_stock').select('variant_id, available');
    const avail = new Map(((stock ?? []) as { variant_id: string; available: number }[]).map((r) => [r.variant_id, r.available]));
    return rows
      .filter((r) => r.product?.status !== 'archived')
      .map((r) => ({
        id: r.id,
        name: r.name,
        product_id: r.product_id,
        product_name: r.product?.name ?? '',
        delivery_mode: r.delivery_mode,
        sale_type: r.sale_type,
        premium: Boolean(r.form_template_id),
        price_satang: r.sale_price_satang,
        active: r.active,
        available: avail.get(r.id) ?? 0,
      }));
  },

  // ===================================================================
  // ตั้งค่าแพ็กเกจแบบพรีเมียม (แม่แบบ + กฎหลายชุดเรียงลำดับ + วันหมดอายุ)
  // ===================================================================
  async variantSetup(actor: Actor | null, variantId: string) {
    requirePermission(actor, 'products.manage');
    const v = await variantById(variantId);
    const [rules, templates] = await Promise.all([
      db().from('rule_sets').select('id, title, phase, active, version').order('sort').order('title'),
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
    if (data.form_template_id && v.sale_type !== 'instant')
      throw errors.unprocessable('sale_type', 'แพ็กเกจแบบพรีเมียมต้องเป็นแบบ "ส่งทันที"');
    unwrap(
      await db().from('product_variants').update(data).eq('id', variantId).select('id'),
    );
    logger.info('premium.variant_setup', { actor: a.userId, variant: variantId });
    return { ok: true };
  },

  // ===================================================================
  // เพิ่มสต๊อกหลายฟอร์ม (inventory.manage)
  // ===================================================================
  async saveStock(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = stockSaveInput.parse(input);
    const v = await variantById(data.variant_id);
    if (!v.form_template_id)
      throw errors.unprocessable('no_template', 'แพ็กเกจนี้ยังไม่ได้เลือกแม่แบบฟอร์ม');
    const fields = await templateFields(v.form_template_id);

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
    if (data.dry_run) return { dry_run: true, summary };

    const sets = built.map((b) => ({
      client_key: b.form.client_key,
      form_no: b.form_no,
      fields,
      data_ciphertext: encryptSecret(
        JSON.stringify({ values: b.form.values, slots: b.form.slots, pins: b.form.pins }),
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
    logger.info('premium.stock_saved', { actor: a.userId, variant: data.variant_id, ...saved });
    return { dry_run: false, summary, saved };
  },

  /** รอบรับเข้าของแพ็กเกจ (ใช้กรอง + คัดลอกรอบรับเข้า) */
  async receipts(actor: Actor | null, variantId: string) {
    requirePermission(actor, 'inventory.manage');
    if (!UUID.test(variantId)) throw errors.badRequest('เลือกแพ็กเกจ');
    const rows = unwrap(
      await db()
        .from('stock_receipts')
        .select('id, received_at, source, cost_satang, note, customer_note, created_at, sets:stock_sets(id, data_ciphertext)')
        .eq('variant_id', variantId)
        .order('created_at', { ascending: false })
        .limit(100),
    ) as {
      id: string;
      sets: { id: string; data_ciphertext: string }[];
      [k: string]: unknown;
    }[];
    // คัดลอกรอบรับเข้า: ส่งเฉพาะโครง (จอที่ติ๊ก + ช่องที่ไม่ใช่ความลับ) ไม่ส่งรหัสผ่าน PIN โค้ด ลิงก์
    const v = await variantById(variantId);
    const fields = await templateFields(v.form_template_id);
    return rows.map(({ sets, ...r }) => ({
      ...r,
      forms: sets.map((s) => {
        const d = JSON.parse(decryptSecret(s.data_ciphertext, key())) as StockForm;
        return {
          slots: d.slots,
          values: Object.fromEntries(
            Object.entries(d.values).filter(([k]) => {
              const f = fields.find((x) => x.key === k);
              return f && !isSecretKind(f.kind) && f.kind !== 'expires_at';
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
    const form: StockForm = { slots: old.slots, values: data.values, pins: data.pins };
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
        .select('code, name, account_type, duration_days, original_price_satang, sale_price_satang, cost_price_satang, delivery_mode, low_stock_threshold, devices, warranty, warranty_days, renewable, active, sort, sale_type, lead_days_min, lead_days_max, form_template_id, rule_set_ids, expiry_mode, claim_days')
        .eq('product_id', productId),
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
  /** GET /premium/products/:id — ข้อมูลก่อนซื้อของแพ็กเกจพรีเมียม (ช่องที่ลูกค้ากรอก + กฎก่อนซื้อ + จำนวนพร้อมขาย) */
  async productInfo(productId: string) {
    const { data } = await db()
      .from('product_variants')
      .select(VARIANT_COLUMNS + ', active')
      .eq('product_id', productId)
      .eq('active', true)
      .not('form_template_id', 'is', null);
    const variants = (data ?? []) as unknown as Variant[];
    if (!variants.length) return [];
    const { data: stock } = await db().rpc('public_variant_stock', { p_product: productId });
    return Promise.all(
      variants.map(async (v) => {
        const fields = await templateFields(v.form_template_id);
        const rules = await rulesFor(v.rule_set_ids);
        return {
          variant_id: v.id,
          available:
            ((stock ?? []) as { variant_id: string; available: number }[]).find((s) => s.variant_id === v.id)
              ?.available ?? 0,
          expiry_mode: v.expiry_mode,
          duration_days: v.duration_days,
          claim_days: v.claim_days,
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

  /** POST /premium/buy — ซื้อทันที (ทุกขั้นในฐานข้อมูล buy_now ธุรกรรมเดียว) */
  async buy(actor: Actor | null, input: unknown, ip: string) {
    const a = requireActor(actor);
    const limit = await rateLimit('checkout', a.userId ?? ip);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = buyNowInput.parse(input);
    const v = await variantById(data.variant_id);
    if (!v.form_template_id) throw errors.unprocessable('not_instant', 'แพ็กเกจนี้ไม่ได้ขายแบบซื้อทันที');
    const fields = await templateFields(v.form_template_id);

    // ช่องที่ลูกค้าต้องกรอกก่อนซื้อ
    const buyer = fields.filter((f) => f.audience === 'buyer');
    const inputs: { key: string; label: string; value: string }[] = [];
    for (const f of buyer) {
      const value = (data.inputs[f.key] ?? '').trim();
      if (f.required && !value) throw errors.unprocessable('input_required', `กรุณากรอก${f.label}`);
      if (value && f.kind === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
        throw errors.unprocessable('input_invalid', `${f.label} ไม่ถูกต้อง`);
      if (value) inputs.push({ key: f.key, label: f.label, value });
    }
    // สำเนากฎ + รูปแบบแสดงผล ณ ตอนซื้อ → ร้านแก้ภายหลังไม่กระทบออเดอร์นี้
    const rules = await rulesFor(v.rule_set_ids);
    const snapshot = {
      rules: rules.map(({ id, title, body, phase, version }) => ({ id, title, body, phase, version })),
      display: fields
        .filter((f) => f.audience === 'stock' && f.deliver)
        .map(({ key, kind, label }) => ({ key, kind, label, secret: isSecretKind(kind) })),
    };

    const { data: res, error } = await db().rpc('buy_now', {
      p_user: a.userId,
      p_email: a.email ?? '',
      p_variant: data.variant_id,
      p_quantity: data.quantity,
      p_idempotency_key: data.idempotency_key,
      p_buyer_inputs: inputs.length ? inputs : null,
      p_snapshot: snapshot,
    });
    let result = res as { order_id: string; existing: boolean } | null;
    if (error) {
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
      // คำขอซ้ำพร้อมกันด้วย key เดิมชนกันที่ unique → คืนออเดอร์ที่สำเร็จแล้ว
      if ((error as { code?: string }).code === '23505' || msg.includes('orders_user_id_idempotency_key')) {
        const { data: o } = await db()
          .from('orders')
          .select('id')
          .eq('user_id', a.userId)
          .eq('idempotency_key', data.idempotency_key)
          .maybeSingle();
        if (o) result = { order_id: (o as { id: string }).id, existing: true };
      }
      if (!result) unwrap({ data: null, error });
    }
    const order = unwrap(
      await db().from('orders').select('id, order_no, status, amount_satang, user_id').eq('id', result!.order_id).maybeSingle(),
      'คำสั่งซื้อ',
    ) as { id: string; order_no: string; status: string; amount_satang: number; user_id: string };
    if (order.user_id !== a.userId) throw errors.notFound('คำสั่งซื้อ');
    if (!result!.existing) {
      logger.info('premium.bought', { user: a.userId, order: order.id, variant: data.variant_id, qty: data.quantity });
      // อีเมล/แจ้งเตือน: อยู่ในคิว outbox แล้ว (ใส่ในธุรกรรมซื้อ) → ส่งทันทีถ้าทำได้ ไม่ได้ก็ให้ cron ลองใหม่
      // ล้มเหลวไม่กระทบเงิน/สต๊อก ลูกค้ายังรับสินค้าผ่านเว็บได้ (premium.outbox.ts)
      await runOutbox({ ref: order.id, limit: 1 }).catch((err) =>
        logger.warn('premium.notify_deferred', { order: order.id, err: String(err) }),
      );
    }
    return { order_id: order.id, order_no: order.order_no, status: order.status, amount_satang: order.amount_satang, existing: result!.existing };
  },

  /** POST /premium/units/:id/claim — แจ้งเคลม: หน่วยเดิมรอตรวจ + ส่งหน่วยทดแทนอัตโนมัติถ้ามีของ (DB premium_claim_unit) */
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
        .select('id, quantity, unit_price_satang, snapshot, buyer_inputs, delivered_at')
        .eq('order_id', orderId)
        .not('snapshot', 'is', null),
    ) as {
      id: string;
      quantity: number;
      unit_price_satang: number;
      delivered_at: string | null;
      buyer_inputs: { label: string; value: string }[] | null;
      snapshot: {
        product_name: string;
        variant_name: string;
        claim_days: number | null;
        rules: { title: string; body: string; phase: string; version: number }[];
        display: { key: string; kind: string; label: string; secret: boolean }[];
      };
    }[];
    const delivered = ['delivered', 'processing', 'paid'].includes(order.status);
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
                .select('id, slot, status, secret_ciphertext, account_expires_at')
                .eq('delivered_order_item_id', it.id)
                .in('status', ['delivered', 'review'])
                .order('slot', { ascending: true })
                .order('created_at')
            : { data: [] };
          const secretKeys = new Set(it.snapshot.display.filter((d) => d.secret).map((d) => d.key));
          return {
            order_item_id: it.id,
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
            rules: it.snapshot.rules.filter((r) => r.phase === 'after' || r.phase === 'both'),
            // แจ้งเคลมได้ถึงเมื่อไร (ปุ่มแจ้งเคลมในการ์ด)
            can_claim: Boolean(
              it.snapshot.claim_days && order.paid_at &&
                new Date(order.paid_at).getTime() + it.snapshot.claim_days * 86_400_000 > Date.now(),
            ),
            // หน่วยที่ใช้งานได้ก่อน · หน่วยที่แจ้งเคลมแล้ว (review) ไว้ท้าย ไม่แสดงค่าเดิม
            units: (
              (units ?? []) as { id: string; slot: number | null; status: string; secret_ciphertext: string; account_expires_at: string | null }[]
            )
              .sort((x, y) => Number(x.status === 'review') - Number(y.status === 'review'))
              .map((u, n) => {
                const review = u.status === 'review';
                const p = review
                  ? { fields: [] as { key?: string; kind?: string; label: string; value: string }[] }
                  : premiumUnitPayload.parse(JSON.parse(decryptSecret(u.secret_ciphertext, key())));
                return {
                  unit_id: u.id,
                  no: n + 1,
                  slot: u.slot,
                  under_review: review,
                  account_expires_at: u.account_expires_at,
                  fields: p.fields.map((f) => ({
                    key: f.key ?? '',
                    kind: f.kind ?? 'text',
                    label: f.label,
                    value: f.value,
                    secret: secretKeys.has(f.key ?? '') || isSecretKind(f.kind ?? ''),
                  })),
                };
              }),
          };
        }),
      ),
    };
  },
};

/** รายชื่อชนิดช่อง (หน้าเว็บใช้สร้างตัวเลือก) */
export const premiumKinds = () =>
  Object.entries(FIELD_KINDS).map(([kind, v]) => ({ kind, ...v }));
