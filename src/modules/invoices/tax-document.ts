import { logger } from '../../common/logger/logger';
import { env } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { emailProvider, sendTaxInvoiceEmail } from '../../shared/mail/email.service';

import { invoiceRepository } from './invoice.repository';
import { buildTaxInvoicePdf } from './tax-pdf';

/**
 * ใบกำกับภาษีระยะ 2: สร้างไฟล์ PDF จริง → เก็บใน bucket ส่วนตัว → แนบอีเมล (docs/ROADMAP.md หัวข้อ 2)
 *
 *   คำขอ approved → generating (ล็อกกันสองงานทำพร้อมกัน) → สร้าง/เก็บ PDF → ส่งอีเมลแนบไฟล์ → emailed
 *   ยังไม่ตั้งค่าอีเมล  = เก็บ PDF ไว้ คำขอกลับเป็นสถานะเดิม (ลูกค้าดาวน์โหลดได้ · แอดมินกดส่งซ้ำได้)
 *   ผิดพลาด         = นับ tax_invoices.pdf_attempts ครบ 3 ครั้งหยุดลอง + แจ้งแอดมิน (ในเว็บ + Telegram)
 *
 * เรียกจาก: tax.service.ts (ตอนอนุมัติ / ส่งซ้ำ / ลูกค้ากดดาวน์โหลด) และงานเบื้องหลัง 'tax-invoice-pdf' (src/jobs/index.ts ทุก 5 นาที)
 * ไฟล์: tax-invoices/<user_id>/<invoice_no>.pdf (migrations/20270102000000_tax_invoice_pdf.sql)
 */

export const TAX_PDF_BUCKET = 'tax-invoices';
/** ลองสร้าง/ส่งอัตโนมัติได้กี่ครั้งก่อนหยุดรอแอดมิน */
export const TAX_PDF_MAX_ATTEMPTS = 3;
/** สถานะ generating ค้างนานกว่านี้ = งานก่อนหน้าล้มกลางทาง → ปล่อยให้ลองใหม่ */
const STUCK_MS = 10 * 60_000;

type PdfState = {
  id: string;
  user_id: string | null;
  invoice_no: string;
  pdf_path: string | null;
  pdf_attempts: number;
  emailed_at: string | null;
};

async function pdfState(invoiceId: string) {
  const { data } = await db()
    .from('tax_invoices')
    .select('id, user_id, invoice_no, pdf_path, pdf_attempts, emailed_at')
    .eq('id', invoiceId)
    .is('voided_at', null)
    .maybeSingle();
  return data as PdfState | null;
}

/**
 * สร้าง PDF + อัปโหลด (ทับไฟล์เดิมได้) + บันทึก pdf_path · คืน path และ bytes (ใช้แนบอีเมลต่อ)
 * สร้างจากข้อมูลในฐานข้อมูลทุกครั้ง (วันที่ในไฟล์ = วันออกใบ) → ได้เอกสารเดิมเสมอ ไม่ต้องดาวน์โหลดไฟล์กลับมา
 */
export async function ensureInvoicePdf(invoiceId: string) {
  const state = await pdfState(invoiceId);
  if (!state) throw new Error('tax_invoice_not_found');
  const inv = await invoiceRepository.byId(invoiceId);
  const bytes = await buildTaxInvoicePdf(inv);
  const path = state.pdf_path ?? `${state.user_id ?? 'guest'}/${state.invoice_no}.pdf`;
  if (!state.pdf_path) {
    const up = await db()
      .storage.from(TAX_PDF_BUCKET)
      .upload(path, bytes, { contentType: 'application/pdf', upsert: true });
    if (up.error) throw new Error(`อัปโหลด PDF ไม่สำเร็จ: ${up.error.message}`);
    await db().from('tax_invoices').update({ pdf_path: path }).eq('id', invoiceId);
  }
  return { path, bytes, inv };
}

/** แจ้งแอดมินเมื่อทำไม่สำเร็จครบจำนวนครั้ง: แจ้งเตือนในเว็บ (ทีมที่มีสิทธิ์ payments.manage) + Telegram (สวิตช์ on_tax_request) */
async function alertAdmins(invoiceNo: string) {
  const { data: roles } = await db()
    .from('role_permissions')
    .select('role_code')
    .eq('permission_code', 'payments.manage');
  const codes = ((roles ?? []) as { role_code: string }[]).map((r) => r.role_code);
  const { data: staff } = codes.length
    ? await db().from('user_roles').select('user_id').in('role_code', codes)
    : { data: [] };
  const users = [...new Set(((staff ?? []) as { user_id: string }[]).map((s) => s.user_id))];
  const title = `ส่งใบกำกับภาษี ${invoiceNo} ไม่สำเร็จ ${TAX_PDF_MAX_ATTEMPTS} ครั้ง`;
  if (users.length)
    await db()
      .from('notifications')
      .insert(
        users.map((user_id) => ({
          user_id,
          type: 'tax_invoice_failed',
          title,
          body: 'ระบบหยุดลองอัตโนมัติแล้ว ตรวจการตั้งค่าอีเมลแล้วกด "ส่งอีเมลซ้ำ" ที่หน้าคำขอใบกำกับภาษี',
          link: `${env().SITE_URL}/admin/tax-requests?status=approved`,
        })),
      );
  // ไม่ส่งชื่อ/เลขภาษี/อีเมลลูกค้าไป Telegram (ตามกติกาเดิมของ 20261224000000_telegram_tax_topup.sql)
  await db().rpc('queue_telegram', { p_event: 'tax_request', p_text: `⚠️ ${title} · ตรวจที่หลังบ้าน` });
}

export type DeliverResult = 'emailed' | 'no_email' | 'failed' | 'busy' | 'skipped';

/**
 * สร้าง PDF + ส่งอีเมลของคำขอ 1 รายการ (ทำซ้ำได้ปลอดภัย)
 *   manual = แอดมินกดส่งซ้ำ → นับครั้งใหม่ และทำได้แม้เคยส่งแล้ว (emailed)
 */
export async function deliverTaxInvoice(requestId: string, opts: { manual?: boolean } = {}): Promise<DeliverResult> {
  const from = opts.manual ? ['approved', 'emailed'] : ['approved'];
  const { data: req } = await db()
    .from('tax_requests')
    .select('status, invoice_id')
    .eq('id', requestId)
    .maybeSingle();
  const r = req as { status: string; invoice_id: string | null } | null;
  if (!r?.invoice_id || !from.includes(r.status)) return 'skipped';

  // ล็อก: เปลี่ยนเป็น generating ได้เฉพาะงานแรก (งานซ้อนกันได้ busy)
  const { data: locked } = await db()
    .from('tax_requests')
    .update({ status: 'generating', updated_at: new Date().toISOString() })
    .eq('id', requestId)
    .eq('status', r.status)
    .select('id');
  if (!locked?.length) return 'busy';
  // คืนสถานะเฉพาะตอนยังเป็น generating (ถ้าแอดมินยกเลิกใบระหว่างนี้ = คง voided ไว้ ไม่ทับ)
  const back = (status: string) =>
    db()
      .from('tax_requests')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', requestId)
      .eq('status', 'generating');
  if (opts.manual)
    await db().from('tax_invoices').update({ pdf_attempts: 0, pdf_error: null }).eq('id', r.invoice_id);

  try {
    const { bytes, inv } = await ensureInvoicePdf(r.invoice_id);
    const sent = await sendTaxInvoiceEmail(inv, bytes);
    if (!sent) {
      await back(r.status); // ยังไม่ตั้งค่าอีเมล: มีไฟล์แล้ว รอส่งเมื่อพร้อม
      return 'no_email';
    }
    await invoiceRepository.markEmailed(r.invoice_id);
    await db().from('tax_invoices').update({ pdf_attempts: 0, pdf_error: null }).eq('id', r.invoice_id);
    await back('emailed');
    return 'emailed';
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    logger.error('tax.pdf_failed', { requestId, err: message });
    const state = await pdfState(r.invoice_id);
    const attempts = (state?.pdf_attempts ?? 0) + 1;
    await db()
      .from('tax_invoices')
      .update({ pdf_attempts: attempts, pdf_error: message })
      .eq('id', r.invoice_id);
    await back(r.status);
    if (attempts === TAX_PDF_MAX_ATTEMPTS && state)
      await alertAdmins(state.invoice_no).catch((e) => logger.error('tax.pdf_alert_failed', { err: e }));
    return 'failed';
  }
}

/**
 * งานเบื้องหลัง 'tax-invoice-pdf' (ทุก 5 นาที · vercel.json):
 *   1) generating ที่ค้างเกิน 10 นาที → กลับเป็นสถานะเดิม
 *   2) คำขอ approved ที่ยังไม่มี PDF หรือยังไม่ได้ส่งอีเมล (เมื่อตั้งค่าอีเมลแล้ว) และยังลองไม่ครบ 3 ครั้ง → ทำต่อ
 */
export async function runTaxInvoicePdf({ limit = 20 } = {}) {
  const stuckBefore = new Date(Date.now() - STUCK_MS).toISOString();
  const { data: stuck } = await db()
    .from('tax_requests')
    .select('id, invoice_id')
    .eq('status', 'generating')
    .lt('updated_at', stuckBefore)
    .limit(50);
  for (const s of (stuck ?? []) as { id: string; invoice_id: string | null }[]) {
    const state = s.invoice_id ? await pdfState(s.invoice_id) : null;
    await db()
      .from('tax_requests')
      .update({ status: state?.emailed_at ? 'emailed' : 'approved', updated_at: new Date().toISOString() })
      .eq('id', s.id)
      .eq('status', 'generating');
  }

  const { data: rows } = await db()
    .from('tax_requests')
    .select('id, invoice_id')
    .eq('status', 'approved')
    .not('invoice_id', 'is', null)
    .order('reviewed_at', { ascending: true })
    .limit(100);
  const canEmail = emailProvider() !== null;
  const result = { reset: stuck?.length ?? 0, emailed: 0, pdf_only: 0, failed: 0 };
  let done = 0;
  for (const row of (rows ?? []) as { id: string; invoice_id: string }[]) {
    if (done >= limit) break;
    const state = await pdfState(row.invoice_id);
    if (!state || state.pdf_attempts >= TAX_PDF_MAX_ATTEMPTS) continue;
    // มี PDF แล้วแต่ยังไม่ตั้งค่าอีเมล = ไม่มีอะไรให้ทำ (ไม่วนสร้างซ้ำทุกรอบ)
    if (state.pdf_path && !canEmail) continue;
    done++;
    const res = await deliverTaxInvoice(row.id);
    if (res === 'emailed') result.emailed++;
    else if (res === 'no_email') result.pdf_only++;
    else if (res === 'failed') result.failed++;
  }
  return result;
}

/** ลิงก์ดาวน์โหลดชั่วคราว 5 นาที (ไม่มีไฟล์ = สร้างให้ก่อน) ← taxService.pdf */
export async function signedInvoicePdf(invoiceId: string) {
  const state = await pdfState(invoiceId);
  if (!state) throw new Error('tax_invoice_not_found');
  const path = state.pdf_path ?? (await ensureInvoicePdf(invoiceId)).path;
  const filename = `${state.invoice_no}.pdf`;
  const res = await db().storage.from(TAX_PDF_BUCKET).createSignedUrl(path, 300, { download: filename });
  if (res.error) throw res.error;
  return { url: res.data.signedUrl, filename, expires_in: 300 };
}
