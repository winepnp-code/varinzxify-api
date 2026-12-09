import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { errors } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import {
  decryptSecret,
  encryptSecret,
} from '../../shared/security/services/crypto.service';

import { inventoryImport, parseInventoryCsv } from './dtos/inventory.dto';
import { inventoryRepository } from './inventory.repository';
import type { DeliveredSecret } from './types/inventory.type';

export const inventoryService = {
  /** นำเข้าสต๊อกทีละรายการหรือหลายรายการ — เข้ารหัสก่อนบันทึกทุกแถว */
  async import(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'inventory.manage');
    const data = inventoryImport.parse(input);
    const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
    const inserted = await inventoryRepository.insertMany(
      data.rows.map((r) => ({
        variant_id: data.variant_id,
        secret_ciphertext: encryptSecret(r.secret, key),
        account_expires_at: r.account_expires_at ?? null,
        batch_label: data.batch_label ?? null,
        created_by: a.userId,
      })),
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
    return {
      order_item_id: item.id,
      product_name: item.variant.product.name,
      variant_name: item.variant.name,
      secrets: secrets.map((s) => decryptSecret(s.secret_ciphertext, key)),
      account_expires_at: secrets[0]?.account_expires_at ?? null,
    };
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
      .select('id, variant_id, order_id')
      .eq('id', orderItemId)
      .single();
    if (error || !item) throw errors.notFound('รายการ');
    const row = item as { id: string; variant_id: string; order_id: string };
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
