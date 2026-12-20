import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';

import { orderRepository } from './order.repository';
import { runGameDelivery } from './game-delivery';
import { fontService } from '../fonts/font.service';

/**
 * งานหลังเงินเข้า (เรียกจาก webhook และการอนุมัติสลิป) — ทำซ้ำได้โดยไม่เกิดผลซ้ำ
 * 1) แจ้งเตือนในระบบ
 * 2) สินค้าโหมด provider (เติมเกม) → คิวส่งให้ผู้ให้บริการ (ดู jobs/deliver-provider)
 */
export async function afterOrderPaid(orderId: string, opts: { strict?: boolean } = {}) {
  // strict = โยนข้อผิดพลาดออกไป (คิว outbox จะลองใหม่ → premium/premium.outbox.ts) · ปกติ = log แล้วไปต่อ
  const order = await orderRepository.byId(orderId);
  if (!order) return;
  if (order.items.some((item) => item.delivery_mode_snapshot === 'provider')) {
    await runGameDelivery().catch(() =>
      logger.warn('game_delivery.pending', { orderId }),
    );
    return; // ช่องทางจำลองใช้กับคำสั่งซื้อทดสอบเท่านั้น
  }

  // ฟอนต์ที่ขายตามประเภทสิทธิ์ → ออกใบอนุญาต + เปิดให้โหลดไฟล์ทันที (fonts/font.service.ts, แจ้งเตือนในฐานข้อมูลเอง)
  if (order.items.some((item) => item.variant?.product?.kind === 'font')) {
    try {
      if (await fontService.issueForOrder(orderId)) return;
    } catch (err) {
      if (opts.strict) throw err;
      logger.warn('font_license.pending', { orderId });
    }
  }

  if (order.user_id) {
    const delivered = order.status === 'delivered';
    const { error } = await db()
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
    if (error && opts.strict) throw error;
  }
}
