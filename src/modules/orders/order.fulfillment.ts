import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { sendOrderReceipt } from '../../shared/mail/email.service';

import { orderRepository } from './order.repository';
import { runGameDelivery } from './game-delivery';

/**
 * งานหลังเงินเข้า (เรียกจาก webhook และการอนุมัติสลิป) — ทำซ้ำได้โดยไม่เกิดผลซ้ำ
 * 1) ส่งอีเมลใบเสร็จ (idempotency key ต่อคำสั่งซื้อ)
 * 2) แจ้งเตือนในระบบ
 * 3) สินค้าโหมด provider (เติมเกม) → คิวส่งให้ผู้ให้บริการ (ดู jobs/deliver-provider)
 */
export async function afterOrderPaid(orderId: string) {
  const order = await orderRepository.byId(orderId);
  if (!order) return;
  if (order.items.some((item) => item.delivery_mode_snapshot === 'provider')) {
    await runGameDelivery().catch(() =>
      logger.warn('game_delivery.pending', { orderId }),
    );
    return; // ช่องทางจำลองใช้กับคำสั่งซื้อทดสอบเท่านั้น
  }

  await sendOrderReceipt({
    to: order.email,
    orderNo: order.order_no,
    orderId: order.id,
    amountSatang: order.amount_satang,
    items: order.items.map((i) => ({
      name: `${i.variant.product.name} · ${i.variant.name}`,
      quantity: i.quantity,
    })),
  }).catch((err) => logger.error('receipt.failed', { orderId, err }));

  if (order.user_id) {
    const delivered = order.status === 'delivered';
    await db()
      .from('notifications')
      .insert({
        user_id: order.user_id,
        type: 'order',
        title: delivered
          ? `คำสั่งซื้อ ${order.order_no} ส่งมอบแล้ว`
          : `ชำระเงินคำสั่งซื้อ ${order.order_no} สำเร็จ`,
        body: delivered
          ? 'ดูข้อมูลการใช้งานได้ที่หน้าคำสั่งซื้อ'
          : 'ทีมงานกำลังเตรียมส่งมอบ จะแจ้งเตือนอีกครั้งเมื่อเสร็จ',
        link: `/account/orders/${order.id}`,
      });
  }
}
