import { AppError } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { runOutbox } from '../premium/premium.outbox';

const checkoutReasons = new Map<string, string>([
  ['insufficient_balance', 'เงินในกระเป๋าลูกค้าไม่พอ'],
  ['payment_failed', 'ชำระจากกระเป๋าไม่สำเร็จ'],
  ['line_sticker_price_changed', 'ราคาสินค้าเปลี่ยนก่อนชำระ'],
  ['line_sticker_unavailable', 'สินค้า LINE ยังไม่พร้อมขาย'],
  ['line_sticker_catalog_unavailable', 'ตรวจสินค้ากับ Nethinat ไม่สำเร็จ'],
  ['line_recipient_unavailable', 'ระบบตรวจสอบผู้รับ LINE ยังไม่พร้อม'],
  ['line_recipient_check_required', 'ต้องตรวจสอบผู้รับ LINE ใหม่'],
  ['not_found', 'ไม่พบสินค้า LINE'],
  ['feature_disabled', 'ช่องทางสั่งซื้อ LINE ถูกปิด'],
  ['orders_paused', 'ร้านพักรับออเดอร์ชั่วคราว'],
]);

export async function queueLineCheckoutFailure(userId: string, requestId: string, productCode: string, error: unknown) {
  const reason = error instanceof AppError
    ? checkoutReasons.get(error.code) ?? (error.status >= 500 ? 'ระบบชำระเงินขัดข้อง' : null)
    : 'ระบบชำระเงินขัดข้อง';
  if (!reason) return;
  const { error: queueError } = await db().rpc('queue_line_order_telegram', {
    p_event: 'line_order_failed',
    p_key: `checkout:${userId}:${requestId}`,
    p_text: `ลูกค้าสั่งซื้อ LINE ไม่สำเร็จ · สินค้า ${productCode} · ${reason}`,
  });
  if (queueError) logger.warn('line_sticker.checkout_alert_queue_failed');
}

/** API ในเครื่องไม่มี Vercel Cron จึงใช้ตัวส่ง outbox เดิมกับรายการแจ้งเตือน LINE ที่ถึงกำหนด */
export async function runLocalLineOrderAlerts() {
  const now = Date.now();
  const due = new Date(now).toISOString();
  const stale = new Date(now - 600_000).toISOString();
  const { data, error } = await db().from('outbox').select('ref_id')
    .eq('kind', 'telegram').in('payload->>event', ['line_order_paid', 'line_order_failed'])
    .or(`and(status.eq.pending,next_at.lte.${due}),and(status.eq.processing,next_at.lte.${stale})`)
    .order('id').limit(50);
  if (error) throw error;
  for (const row of data as { ref_id: string }[]) await runOutbox({ ref: row.ref_id });
}
