import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { sendExpiryReminder } from '../../shared/mail/email.service';
import { sendTelegram } from '../../shared/notify/telegram';
import { afterOrderPaid } from '../orders/order.fulfillment';

import { allocateFromProvider } from './premium.provider';

/**
 * ตัวทำงานคิวแจ้งเตือน (outbox) — migration 20261221000000_premium_phase2.sql (+ ชนิดงานใหม่ใน 20261223000100_premium_phase3.sql)
 *   order_paid        = อีเมลใบเสร็จ + แจ้งเตือนในเว็บ (buy_now / ต่ออายุ ใส่คิวในธุรกรรมเดียวกับการซื้อ)
 *   telegram          = แจ้งร้านทาง Telegram (DB queue_telegram) ข้อความอยู่ใน payload.text
 *   provider_allocate = ขอโค้ด/ลิงก์จากผู้ให้บริการให้รายการที่จ่ายแล้ว (premium.provider.ts)
 *   unit_expiring     = อีเมลแจ้งลูกค้าว่าสิทธิ์ใกล้หมด (DB premium_expiry_reminders)
 * ล้มเหลว = ลองใหม่ 2/4/8/16 นาที ครบ 5 ครั้ง = failed (แอดมินกดส่งใหม่ได้ที่ งานค้าง)
 * เรียกจาก: cron 'outbox' ทุก 1 นาที (jobs/index.ts) และหลังซื้อทันที (เฉพาะออเดอร์นั้น)
 * ส่งซ้ำได้อย่างปลอดภัย: อีเมลมี idempotency key · ผู้ให้บริการได้รหัสคำขอเดิม (request_id) ทุกครั้ง
 */
export type OutboxJob = { id: number; kind: string; ref_id: string; attempts: number; payload: Record<string, unknown> | null };

/** งานแต่ละชนิด → ฟังก์ชันที่ทำ (โยนข้อผิดพลาด = ให้คิวลองใหม่) */
export const outboxHandlers: Record<string, (job: OutboxJob) => Promise<void>> = {
  order_paid: (job) => afterOrderPaid(job.ref_id, { strict: true }),
  telegram: (job) => sendTelegram(String(job.payload?.text ?? '')),
  provider_allocate: (job) => allocateFromProvider(job.ref_id),
  unit_expiring: (job) => expiryEmail(job.ref_id),
};

/** อีเมลแจ้งหมดอายุของ 1 จอ (ต่ออายุไปแล้ว = ไม่ต้องส่ง) */
async function expiryEmail(unitId: string) {
  const { data } = await db()
    .from('inventory')
    .select('slot, status, account_expires_at, expiry_reminded_at, item:order_items!inventory_delivered_item_fk(snapshot, order:orders(email))')
    .eq('id', unitId)
    .maybeSingle();
  const u = data as unknown as {
    slot: number | null;
    status: string;
    account_expires_at: string | null;
    expiry_reminded_at: string | null;
    item: { snapshot: { product_name?: string; variant_name?: string } | null; order: { email: string } | null } | null;
  } | null;
  if (!u || u.status !== 'delivered' || !u.account_expires_at || !u.expiry_reminded_at || !u.item?.order?.email) return;
  await sendExpiryReminder({
    to: u.item.order.email,
    unitId,
    product: u.item.snapshot?.product_name ?? 'สินค้า',
    variant: u.item.snapshot?.variant_name ?? '',
    slot: u.slot,
    expiresAt: u.account_expires_at,
  });
}

export async function runOutbox(opts: { limit?: number; ref?: string } = {}) {
  const { data, error } = await db().rpc('outbox_claim', {
    p_limit: opts.limit ?? 20,
    p_ref: opts.ref ?? null,
  });
  if (error) throw error;
  const jobs = (data ?? []) as OutboxJob[];
  // Telegram: รวมข้อความที่รอในรอบนี้เป็นก้อนเดียว (Telegram จำกัด ~20 ข้อความ/นาที/กลุ่ม — ส่งทีละอันแล้วโดนปฏิเสธ)
  const tg = await sendTelegramBatch(jobs.filter((j) => j.kind === 'telegram'));
  let done = tg.done;
  let failed = tg.failed;
  for (const job of jobs.filter((j) => j.kind !== 'telegram')) {
    let message: string | null = null;
    try {
      const handler = outboxHandlers[job.kind];
      if (!handler) throw new Error(`unknown outbox kind ${job.kind}`);
      await handler(job);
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

/** ข้อความต่อก้อน (Telegram รับได้ 4096 ตัวอักษร เผื่อไว้) */
const TELEGRAM_CHUNK = 3800;

/**
 * ส่งงาน Telegram หลายงานรวมเป็นข้อความน้อยที่สุด (คั่นด้วยบรรทัดว่าง เรียงตามลำดับที่เกิด)
 * ก้อนไหนส่งสำเร็จ = งานในก้อนนั้นเสร็จทั้งหมด · ล้มเหลว = งานในก้อนนั้นลองใหม่ตามรอบปกติ
 * เรียกจาก: runOutbox ด้านบน
 */
async function sendTelegramBatch(jobs: OutboxJob[]) {
  const chunks: OutboxJob[][] = [];
  let size = 0;
  for (const job of [...jobs].sort((a, b) => a.id - b.id)) {
    const len = String(job.payload?.text ?? '').length + 2;
    if (!chunks.length || size + len > TELEGRAM_CHUNK) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(job);
    size += len;
  }
  let done = 0;
  let failed = 0;
  for (const chunk of chunks) {
    let message: string | null = null;
    try {
      await outboxHandlers.telegram!({
        ...chunk[0]!,
        payload: { text: chunk.map((j) => String(j.payload?.text ?? '')).join('\n\n') },
      });
      done += chunk.length;
    } catch (err) {
      failed += chunk.length;
      message = err instanceof Error ? err.message : String(err);
      logger.warn('outbox.failed', { kind: 'telegram', ids: chunk.map((j) => j.id), attempts: chunk[0]!.attempts });
    }
    for (const job of chunk) await db().rpc('outbox_finish', { p_id: job.id, p_error: message });
  }
  return { done, failed };
}
