import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { afterOrderPaid } from '../orders/order.fulfillment';

/**
 * ตัวทำงานคิวแจ้งเตือน (outbox) — migration 20261221000000_premium_phase2.sql
 *   buy_now ใส่คิว 'order_paid' ในธุรกรรมเดียวกับการซื้อ (ซื้อสำเร็จ = มีคิวแน่นอน)
 *   ตัวทำงานนี้ส่งอีเมลใบเสร็จ + แจ้งเตือนในเว็บ · ล้มเหลว = ลองใหม่ 2/4/8/16 นาที ครบ 5 ครั้ง = failed
 *   เรียกจาก: cron 'outbox' ทุก 1 นาที (jobs/index.ts) และหลังซื้อทันที (premium.service.ts buy, เฉพาะออเดอร์นั้น)
 * ส่งซ้ำได้อย่างปลอดภัย: อีเมลมี idempotency key ต่อออเดอร์ · แจ้งเตือนในเว็บบันทึกหลังอีเมลสำเร็จ
 */
type Job = { id: number; kind: string; ref_id: string; attempts: number };

/** งานแต่ละชนิด → ฟังก์ชันที่ทำ (โยนข้อผิดพลาด = ให้คิวลองใหม่) */
export const outboxHandlers: Record<string, (refId: string) => Promise<void>> = {
  order_paid: (orderId) => afterOrderPaid(orderId, { strict: true }),
};

export async function runOutbox(opts: { limit?: number; ref?: string } = {}) {
  const { data, error } = await db().rpc('outbox_claim', {
    p_limit: opts.limit ?? 20,
    p_ref: opts.ref ?? null,
  });
  if (error) throw error;
  let done = 0;
  let failed = 0;
  for (const job of (data ?? []) as Job[]) {
    let message: string | null = null;
    try {
      const handler = outboxHandlers[job.kind];
      if (!handler) throw new Error(`unknown outbox kind ${job.kind}`);
      await handler(job.ref_id);
      done++;
    } catch (err) {
      failed++;
      message = err instanceof Error ? err.message : String(err);
      // ไม่ log ข้อมูลลูกค้า มีแค่รหัสงาน/ออเดอร์
      logger.warn('outbox.failed', { id: job.id, kind: job.kind, ref: job.ref_id, attempts: job.attempts });
    }
    await db().rpc('outbox_finish', { p_id: job.id, p_error: message });
  }
  return { done, failed };
}
