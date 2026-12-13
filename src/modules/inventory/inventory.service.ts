import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import {
  decryptSecret,
  encryptSecret,
} from '../../shared/security/services/crypto.service';

import {
  inventoryImport,
  parseInventoryCsv,
  parseStructuredInventoryCsv,
  type InventoryImportInput,
} from './dtos/inventory.dto';
import {
  deliveryTemplate,
  formatDelivery,
  storedDelivery,
} from './dtos/delivery-template';
import { inventoryRepository } from './inventory.repository';
import type { DeliveredSecret } from './types/inventory.type';

async function templateFor(variantId: string) {
  const variant = unwrap(
    await db()
      .from('product_variants')
      .select('delivery_template')
      .eq('id', variantId)
      .single(),
    'แพ็กเกจ',
  ) as { delivery_template: unknown };
  return deliveryTemplate.nullish().parse(variant.delivery_template);
}

export const inventoryService = {
  /** นำเข้าสต๊อกทีละรายการหรือหลายรายการ — เข้ารหัสก่อนบันทึกทุกแถว */
  async import(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = inventoryImport.parse(input);
    const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
    const template = await templateFor(data.variant_id);
    const inserted = await inventoryRepository.insertMany(
      data.rows.map((r, index) => {
        let secret: string;
        if ('fields' in r && template) {
          try {
            secret = JSON.stringify(formatDelivery(template, r.fields));
          } catch (error) {
            throw errors.badRequest(
              `ชุดที่ ${index + 1} ${error instanceof Error ? error.message : 'ข้อมูลไม่ถูกต้อง'}`,
            );
          }
        } else if ('secret' in r && !template) secret = r.secret;
        else
          throw errors.badRequest(
            template ? 'แพ็กเกจนี้ต้องนำเข้าตามแบบฟอร์ม' : 'แพ็กเกจนี้ยังไม่มีแบบฟอร์ม',
          );
        return {
          variant_id: data.variant_id,
          secret_ciphertext: encryptSecret(secret, key),
          structured_delivery: 'fields' in r,
          account_expires_at: r.account_expires_at ?? null,
          batch_label: data.batch_label ?? null,
          created_by: a.userId,
        };
      }),
    );
    // ส่งของให้คิวพรีออเดอร์ / รายการที่รอสต๊อกทันที (ตามลำดับเวลาชำระเงิน)
    const { data: fulfilled, error: fulErr } = await db().rpc(
      'fulfil_waiting_items',
      { p_variant: data.variant_id },
    );
    if (fulErr) throw fulErr;
    logger.info('inventory.import', {
      actor: a.userId,
      variant: data.variant_id,
      inserted,
      fulfilled,
    });
    return { inserted, fulfilled: Number(fulfilled ?? 0) };
  },

  async importCsv(
    actor: Actor | null,
    variantId: string,
    csv: string,
    batchLabel?: string,
  ) {
    requirePermission(actor, 'inventory.manage');
    const template = await templateFor(variantId);
    if (template) {
      let rows: InventoryImportInput['rows'];
      try {
        rows = parseStructuredInventoryCsv(csv, template);
      } catch (error) {
        throw errors.badRequest(
          error instanceof Error ? error.message : 'รูปแบบ CSV ไม่ถูกต้อง',
        );
      }
      return this.import(actor, {
        variant_id: variantId,
        batch_label: batchLabel,
        rows,
      });
    }
    const { rows, errors: rowErrors } = parseInventoryCsv(csv);
    if (rowErrors.length)
      throw errors.badRequest('ไฟล์ CSV มีข้อผิดพลาด', rowErrors.slice(0, 50));
    return this.import(actor, {
      variant_id: variantId,
      batch_label: batchLabel,
      rows,
    });
  },

  lowStock(actor: Actor | null) {
    requirePermission(actor, 'inventory.manage');
    return inventoryRepository.lowStock();
  },

  /** ถอดรหัสข้อมูลส่งมอบให้เจ้าของคำสั่งซื้อ (หรือพนักงาน) เท่านั้น — ไม่ cache */
  async reveal(
    actor: Actor | null,
    orderItemId: string,
  ): Promise<DeliveredSecret> {
    const a = requireActor(actor);
    const { item, secrets } =
      await inventoryRepository.deliveredFor(orderItemId);
    const isOwner = item.order.user_id === a.userId;
    if (!isOwner && !a.permissions.has('orders.manage'))
      throw errors.notFound('รายการ');
    if (
      !['delivered', 'processing'].includes(item.order.status) ||
      !item.delivered_at
    ) {
      throw errors.unprocessable('not_delivered', 'รายการนี้ยังไม่ได้ส่งมอบ');
    }
    const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
    if (!isOwner)
      logger.info('inventory.reveal_by_staff', {
        actor: a.userId,
        orderItemId,
      });
    const units = secrets.map((s) => {
      const text = decryptSecret(s.secret_ciphertext, key);
      return s.structured_delivery
        ? storedDelivery.parse(JSON.parse(text))
        : { fields: [], text };
    });
    return {
      order_item_id: item.id,
      product_name: item.variant.product.name,
      variant_name: item.variant.name,
      secrets: units.map((unit) => unit.text),
      units,
      account_expires_at: secrets[0]?.account_expires_at ?? null,
    };
  },

  async confirmFontEmailSent(actor: Actor | null, orderItemId: string) {
    requirePermission(actor, 'orders.manage');
    const confirmed = unwrap(await db().rpc('confirm_font_email_sent', { p_item: orderItemId }));
    if (!confirmed) throw errors.conflict('cannot_deliver', 'รายการนี้ยังบันทึกการส่งอีเมลไม่ได้');
    return { ok: true };
  },

  /** แอดมินส่งมอบด้วยตนเอง (โหมด manual) — เข้ารหัสข้อความแล้วผูกกับรายการ */
  async deliverManually(
    actor: Actor | null,
    orderItemId: string,
    secret: string,
  ) {
    const a = requirePermission(actor, 'orders.manage');
    const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
    const { data: item, error } = await db()
      .from('order_items')
      .select(
        'id, variant_id, order_id, delivered_at, delivery_mode_snapshot, order:orders(paid_at,status)',
      )
      .eq('id', orderItemId)
      .single();
    if (error || !item) throw errors.notFound('รายการ');
    const row = item as unknown as {
      id: string;
      variant_id: string;
      order_id: string;
      delivered_at: string | null;
      delivery_mode_snapshot: string | null;
      order: { paid_at: string | null; status: string };
    };
    if (
      row.delivery_mode_snapshot === 'provider' ||
      row.delivered_at ||
      !row.order.paid_at ||
      !['processing', 'paid'].includes(row.order.status)
    )
      throw errors.conflict('cannot_deliver', 'รายการนี้ส่งมอบด้วยตนเองไม่ได้');
    const { error: insErr } = await db()
      .from('inventory')
      .insert({
        variant_id: row.variant_id,
        secret_ciphertext: encryptSecret(secret, key),
        status: 'delivered',
        reserved_order_id: row.order_id,
        delivered_order_item_id: row.id,
        delivered_at: new Date().toISOString(),
        created_by: a.userId,
      });
    if (insErr) throw insErr;
    await db()
      .from('order_items')
      .update({ delivered_at: new Date().toISOString(), delivery_note: null })
      .eq('id', row.id);
    // ถ้าทุกรายการส่งครบแล้ว ปิดคำสั่งซื้อ
    const { data: pending } = await db()
      .from('order_items')
      .select('id')
      .eq('order_id', row.order_id)
      .is('delivered_at', null);
    if (!pending?.length) {
      await db()
        .from('orders')
        .update({ status: 'delivered', delivered_at: new Date().toISOString() })
        .eq('id', row.order_id)
        .eq('status', 'processing');
    }
    return { ok: true };
  },
};
