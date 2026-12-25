import { randomUUID } from 'node:crypto';
import { after } from 'next/server';

import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';

/**
 * แจ้ง Telegram เรื่องเงินในกระเป๋าลูกค้า (สวิตช์ "เติมเงิน" on_topup ที่ /admin/settings/telegram)
 *   ลูกค้าเติมเอง / สลิปรอตรวจ = ฐานข้อมูลใส่คิวให้ (migration 20270107000000_telegram_alert_feed.sql)
 *   ทีมงานปรับยอดให้           = queueBalanceAlert ด้านล่าง (เรียกจาก wallet.service.ts adjust)
 * ใส่คิวแล้วเรียก sendTopupAlertsSoon เพื่อส่งทันที ไม่ต้องรองาน cron 'outbox'
 * การแจ้งเตือนพลาดต้องไม่ทำให้เรื่องเงินล้ม → จับ error ไว้ทั้งหมด แค่บันทึก log
 */

/** ส่งทันทีเฉพาะข้อความที่เพิ่งเกิด (ของเก่าที่ค้างปล่อยให้งาน cron จัดการ กันข้อความย้อนหลังทะลัก) */
const FRESH_MS = 10 * 60_000;

const baht = (satang: number) =>
  (satang / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** ทีมงานเพิ่ม/หัก/คืนเครดิตให้ลูกค้า → ใส่คิว (ไม่ส่งหมายเหตุที่ทีมงานพิมพ์ อาจมีข้อมูลส่วนตัว) */
export async function queueBalanceAlert(input: {
  actorId: string;
  userId: string;
  deltaSatang: number;
  balanceSatang: number;
  refund: boolean;
}) {
  try {
    const [user, actor] = await Promise.all([
      db().rpc('tg_who', { p_user: input.userId }),
      db().rpc('tg_who', { p_user: input.actorId }),
    ]);
    const head = input.deltaSatang < 0 ? '[หักเงิน]' : input.refund ? '[คืนเครดิต]' : '[เพิ่มเงิน]';
    const { error } = await db().rpc('queue_telegram_once', {
      p_event: 'topup',
      p_key: `balance:${randomUUID()}`, // ปรับทุกครั้งแจ้งทุกครั้ง
      p_text: [
        head,
        `ชื่อผู้ใช้: ${String(user.data ?? input.userId.slice(0, 8))}`,
        `จำนวน: ${baht(Math.abs(input.deltaSatang))} บาท`,
        `ยอดคงเหลือ: ${baht(input.balanceSatang)} บาท`,
        `โดยทีมงาน: ${String(actor.data ?? input.actorId.slice(0, 8))}`,
      ].join('\n'),
    });
    if (error) throw error;
  } catch {
    logger.warn('telegram.balance_queue_failed');
  }
}

/** ส่งข้อความเรื่องเงินที่เพิ่งเข้าคิว ผ่านตัวส่งเดิม (premium.outbox.ts) ส่งไม่สำเร็จ = ค้างในคิวให้ลองใหม่ */
export async function sendTopupAlerts() {
  const now = Date.now();
  const { data, error } = await db()
    .from('outbox')
    .select('ref_id')
    .eq('kind', 'telegram')
    .eq('payload->>event', 'topup')
    .eq('status', 'pending')
    .lte('next_at', new Date(now).toISOString())
    .gte('created_at', new Date(now - FRESH_MS).toISOString())
    .order('id')
    .limit(10);
  if (error) throw error;
  if (!data?.length) return;
  // โหลดตอนใช้: ตัวส่งพ่วงระบบออเดอร์ซึ่งเรียกกระเป๋าเงินกลับมา (กัน import วน)
  const { runOutbox } = await import('../premium/premium.outbox');
  for (const row of data as { ref_id: string }[]) await runOutbox({ ref: row.ref_id });
}

/** ส่งหลังตอบคำขอเสร็จ ลูกค้า/แอดมินไม่ต้องรอ Telegram · เรียกนอก request (เช่นเทสต์) = ข้าม */
export function sendTopupAlertsSoon() {
  try {
    after(() => sendTopupAlerts().catch(() => logger.warn('telegram.topup_send_failed')));
  } catch {
    // ไม่ได้อยู่ใน request ของ Next.js
  }
}
