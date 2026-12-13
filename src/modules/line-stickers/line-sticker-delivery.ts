import { z } from 'zod';

import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { lineGiftShop, linePartnerProductId } from './line-product';
import { decryptLineDelivery } from './line-recipient';
import { nethinatKey, nethinatRequest } from './nethinat.connection';

type Job = { order_id: string; product_code: string; recipient_enc: string; claim_token: string; submitted_at: string | null; created_at: string };
type Outcome = { status: 'processing' | 'review' | 'succeeded' | 'refunded'; number?: string; note?: string };
const partnerResult = z.object({
  ok: z.boolean().optional(), orderNo: z.string().max(100).optional(), partnerRef: z.string().optional(),
  status: z.string().optional(), ambiguous: z.boolean().optional(), refunded: z.boolean().optional(),
  code: z.string().optional(), error: z.union([z.string(), z.object({ code: z.string().optional() })]).optional(),
});

// Only documented rejections of the initial order request establish that it never charged the partner.
const rejectedOrders = new Map<string, string>([
  ['400:LINE_ID_SEARCH_DISABLED', 'กรุณาสั่งใหม่โดยใช้ลิงก์เพิ่มเพื่อนจาก QR ใน LINE แบบไม่มี ~'],
  ['400:INVALID_SHOP_ID', 'ข้อมูลสินค้าไม่ถูกต้อง กรุณาติดต่อร้านค้า'],
  ['400:INVALID_PRODUCT_ID', 'ข้อมูลสินค้าไม่ถูกต้อง กรุณาติดต่อร้านค้า'],
  ['400:MISSING_RECIPIENT', 'กรุณาตรวจข้อมูลผู้รับ LINE แล้วสั่งใหม่'],
  ['400:RECIPIENT_TOO_LONG', 'กรุณาตรวจข้อมูลผู้รับ LINE แล้วสั่งใหม่'],
  ['400:INVALID_PRESENT_MESSAGE', 'ข้อความของขวัญไม่ถูกต้อง กรุณาแก้ข้อความแล้วสั่งใหม่'],
  ['401:MISSING_OR_INVALID_API_KEY', 'ร้านยังเชื่อมต่อ Nethinat ไม่ได้ กรุณาติดต่อร้านค้า'],
  ['401:INVALID_API_KEY', 'ร้านยังเชื่อมต่อ Nethinat ไม่ได้ กรุณาติดต่อร้านค้า'],
  ['402:INSUFFICIENT_BALANCE', 'เครดิต Nethinat ของร้านไม่เพียงพอ กรุณาติดต่อร้านค้า'],
  ['403:IP_NOT_WHITELISTED', 'IP ของร้านยังไม่ได้รับอนุญาตจาก Nethinat กรุณาติดต่อร้านค้า'],
  ['403:ACCOUNT_INACTIVE', 'บัญชี Nethinat ของร้านยังใช้งานไม่ได้ กรุณาติดต่อร้านค้า'],
  ['403:API_DISABLED', 'API ของร้านยังใช้งานไม่ได้ กรุณาติดต่อร้านค้า'],
  ['404:PRODUCT_NOT_FOUND', 'สินค้านี้จัดส่งไม่ได้ กรุณาเลือกสินค้า LINE รายการอื่น'],
  ['429:RATE_LIMIT_EXCEEDED', 'Nethinat จำกัดจำนวนคำขอ กรุณาลองสั่งใหม่ภายหลัง'],
  ['429:TOO_MANY_AUTH_FAILURES', 'ร้านยังเชื่อมต่อ Nethinat ไม่ได้ กรุณาติดต่อร้านค้า'],
  ['500:ORDER_INSERT_ERROR', 'Nethinat สร้างคำสั่งซื้อไม่สำเร็จ กรุณาลองสั่งใหม่ภายหลัง'],
  ...[502, 503].flatMap(status => [
    [`${status}:PRICE_UNAVAILABLE`, 'Nethinat ตรวจราคาสินค้าไม่ได้ กรุณาลองสั่งใหม่ภายหลัง'] as const,
    [`${status}:OUT_OF_STOCK`, 'สินค้ายังจัดส่งไม่ได้ กรุณาลองสั่งใหม่ภายหลัง'] as const,
    [`${status}:RATE_LIMIT_UNAVAILABLE`, 'ระบบจัดส่งยังไม่พร้อม กรุณาลองสั่งใหม่ภายหลัง'] as const,
  ]),
]);
const refundedNote = 'กรุณาตรวจว่าผู้รับเพิ่มเพื่อนได้และยังไม่มีสินค้าชุดนี้ก่อนสั่งใหม่';

async function processJob(job: Job): Promise<Outcome> {
  const partnerRef = `VZX-LINE-${job.order_id}`;
  let response: Response;
  if (job.submitted_at) {
    response = await nethinatRequest('order_status', { partner_ref: partnerRef });
  } else {
    const delivery = decryptLineDelivery(job.recipient_enc);
    const key = await nethinatKey();
    const canSubmit = unwrap(await db().rpc('start_line_sticker_submission', { p_order: job.order_id, p_token: job.claim_token }));
    if (!canSubmit) return { status: 'processing' };
    response = await nethinatRequest('order', { shop_id: lineGiftShop(job.product_code), product_id: linePartnerProductId(job.product_code), ...delivery, partner_ref: partnerRef }, key);
  }

  const result = partnerResult.safeParse(await response.json().catch(() => null));
  const data = result.success ? result.data : undefined;
  if (data?.partnerRef && data.partnerRef !== partnerRef) return { status: 'review', note: 'เลขอ้างอิงจาก Nethinat ไม่ตรงกับรายการ' };
  if (data && !data.ambiguous) {
    if (response.ok && data.ok && data.partnerRef === partnerRef) {
      if (data.status === 'completed' && data.refunded !== true) return { status: 'succeeded', number: data.orderNo };
      if (data.status === 'failed' && data.refunded === true) return { status: 'refunded', number: data.orderNo, note: refundedNote };
    }
    if (!job.submitted_at && !data.ok) {
      const code = data.code ?? (typeof data.error === 'string' ? data.error : data.error?.code);
      if (response.status === 422 && code === 'DELIVERY_FAILED_REFUNDED' && data.refunded === true) {
        return { status: 'refunded', number: data.orderNo, note: refundedNote };
      }
      const rejection = code && rejectedOrders.get(`${response.status}:${code}`);
      if (rejection) return { status: 'refunded', note: rejection };
    }
  }
  if (response.status === 401 || response.status === 403) return { status: 'review', note: 'ตรวจสอบคีย์หรือ IP Whitelist ของ Nethinat' };
  return { status: 'processing', number: data?.orderNo, note: 'รอผลยืนยันจาก Nethinat' };
}

/** เฉพาะคิว LINE มีเวลาเผื่อรอ Partner API ก่อนให้ cron ถามผลต่อด้วยเลขอ้างอิงเดิม */
export async function runLineStickerDelivery(orderId?: string) {
  const [job] = unwrap<Job[]>(await db().rpc('claim_line_sticker', { p_order: orderId ?? null }));
  if (!job) return { processed: 0 };
  let outcome = await processJob(job).catch((): Outcome => ({ status: 'processing', note: 'รอผลยืนยันจาก Nethinat' }));
  if (outcome.status === 'processing' && Date.now() - Date.parse(job.submitted_at ?? job.created_at) >= 30 * 60_000) {
    outcome = { ...outcome, status: 'review', note: 'ยังยืนยันการส่งไม่ได้ กรุณาตรวจสอบกับ Nethinat' };
  }
  unwrap(await db().rpc('settle_line_sticker', {
    p_order: job.order_id, p_token: job.claim_token, p_status: outcome.status,
    p_partner_no: outcome.number ?? null, p_note: outcome.note ?? null,
  }));
  // เครื่องพัฒนาไม่มี Vercel cron จึงถามซ้ำเฉพาะงานที่เพิ่งส่งหรือยังประมวลผลอยู่
  if (process.env.NODE_ENV === 'development' && outcome.status === 'processing') {
    setTimeout(() => { void runLineStickerDelivery(job.order_id).catch(() => undefined); }, 31_000).unref();
  }
  return { processed: 1 };
}
