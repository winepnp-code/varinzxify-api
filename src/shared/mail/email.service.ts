import { createTransport, type Transporter } from 'nodemailer';
import { Resend } from 'resend';

import { env } from '../../config/env.validation';
import { formatTHB } from '../validators';

/**
 * ส่งอีเมลถึงลูกค้า/ร้าน — เลือกช่องทางจาก env ฝั่ง API (ไม่ส่งไปหน้าเว็บ):
 *   1) RESEND_API_KEY มีค่า → Resend (ต้องยืนยันโดเมนผู้ส่งใน Resend)
 *   2) SMTP_HOST + SMTP_USER + SMTP_PASS มีค่า → SMTP (เช่น Gmail + รหัสผ่านแอป ไม่ต้องมีโดเมน)
 *   3) ไม่มีทั้งคู่ → ไม่ส่ง (ฟังก์ชันคืน false · ใบเสร็จข้ามไป)
 * ทดสอบจากหลังบ้าน: POST /admin/email/test (modules/admin/admin.controller.ts)
 */
let resend: Resend | null | undefined;
let smtp: Transporter | null | undefined;

/** ช่องทางที่ใช้อยู่ตอนนี้ */
export function emailProvider(): 'resend' | 'smtp' | null {
  const e = env();
  if (e.RESEND_API_KEY) return 'resend';
  if (e.SMTP_HOST && e.SMTP_USER && e.SMTP_PASS) return 'smtp';
  return null;
}

/** ผู้ส่ง: EMAIL_FROM · ถ้ายังเป็นค่าตัวอย่างและใช้ SMTP → ใช้อีเมลที่ล็อกอิน SMTP (Gmail บังคับให้ตรงกัน) */
export function emailFrom() {
  const e = env();
  if (emailProvider() === 'smtp' && /@example\.com>?$/.test(e.EMAIL_FROM)) return `varinzxify <${e.SMTP_USER}>`;
  return e.EMAIL_FROM;
}

/** ไฟล์แนบ (เช่น PDF ใบกำกับภาษี ← modules/invoices/tax-document.ts) · รูปแบบเดียวกันใช้ได้ทั้ง Resend และ SMTP */
type Attachment = { filename: string; content: Buffer; contentType: string };
type Mail = { to: string | string[]; subject: string; html: string; attachments?: Attachment[] };

/**
 * ส่ง 1 ฉบับ: คืน true = ส่งแล้ว · false = ยังไม่ตั้งค่าอีเมล · ส่งไม่ผ่าน = โยนข้อผิดพลาด (ให้คิวลองใหม่)
 *   key = กันส่งซ้ำ (Resend ใช้ idempotency key · SMTP ใช้เป็น Message-ID ให้กล่องอีเมลรู้ว่าเป็นฉบับเดียวกัน)
 */
async function deliver(mail: Mail, key: string, label: string): Promise<boolean> {
  const provider = emailProvider();
  if (!provider) {
    console.info(`[email] ยังไม่ได้ตั้งค่าอีเมล (RESEND_API_KEY หรือ SMTP_*) ข้าม${label}`);
    return false;
  }
  if (provider === 'resend') {
    resend ??= new Resend(env().RESEND_API_KEY);
    const { error } = await resend.emails.send({ from: emailFrom(), ...mail }, { idempotencyKey: key });
    if (error) throw new Error(`ส่ง${label}ไม่สำเร็จ: ${error.message}`);
    return true;
  }
  const e = env();
  smtp ??= createTransport({
    host: e.SMTP_HOST,
    port: e.SMTP_PORT,
    secure: e.SMTP_PORT === 465, // 465 = SSL ตั้งแต่ต้น · 587 = STARTTLS
    requireTLS: e.SMTP_PORT !== 465,
    auth: { user: e.SMTP_USER, pass: e.SMTP_PASS },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  const domain = (e.SMTP_USER ?? '').split('@')[1] || 'varinzxify.local';
  try {
    await smtp.sendMail({
      from: emailFrom(),
      ...mail,
      messageId: `<${key.replace(/[^\w.-]+/g, '.')}@${domain}>`,
    });
  } catch (err) {
    // ข้อความผิดพลาดจาก SMTP ไม่มีรหัสผ่าน (ไม่ใส่ค่า auth ลงข้อความ)
    throw new Error(`ส่ง${label}ไม่สำเร็จ: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/** อีเมลทดสอบจากหลังบ้าน (ปุ่ม "ส่งอีเมลทดสอบ") */
export async function sendTestEmail(to: string) {
  return deliver(
    {
      to,
      subject: 'ทดสอบการส่งอีเมลจากร้าน varinzxify',
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:480px;margin:auto">
      <h2 style="font-weight:500">ส่งอีเมลได้แล้ว ✅</h2>
      <p>ระบบส่งใบเสร็จ ใบกำกับภาษี และแจ้งเตือนถึงลูกค้าผ่านช่องทาง <b>${emailProvider()}</b></p>
    </div>`,
    },
    `test/${Date.now()}`,
    'อีเมลทดสอบ',
  );
}

function escapeHtml(s: string) {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
}

export async function sendOrderReceipt(input: {
  to: string;
  orderNo: string;
  orderId: string;
  amountSatang: number;
  items: { name: string; quantity: number }[];
}) {
  const link = `${env().SITE_URL}/orders?no=${encodeURIComponent(input.orderNo)}`;
  const rows = input.items
    .map(
      (i) =>
        `<tr><td style="padding:6px 0">${escapeHtml(i.name)}</td><td style="text-align:right">x${i.quantity}</td></tr>`,
    )
    .join('');

  await deliver(
    {
      to: input.to,
      subject: `ใบเสร็จคำสั่งซื้อ ${input.orderNo}`,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:480px;margin:auto">
      <h2 style="font-weight:500">ขอบคุณที่สั่งซื้อค่ะ</h2>
      <p>คำสั่งซื้อ <b>${escapeHtml(input.orderNo)}</b> ชำระเงินเรียบร้อยแล้ว</p>
      <table style="width:100%;border-collapse:collapse">${rows}</table>
      <p style="font-size:18px">ยอดรวม <b>${formatTHB(input.amountSatang)}</b></p>
      <p><a href="${link}" style="color:#b83e78">ดูสถานะคำสั่งซื้อ</a></p>
    </div>`,
    },
    `receipt/${input.orderId}`,
    'ใบเสร็จ',
  ).catch((err) => console.error('[email]', err instanceof Error ? err.message : err));
}

/** ส่งใบเสร็จ PDF เมื่อลูกค้ากดขอจากหน้าเอกสาร */
export async function sendReceiptDocumentEmail(input: {
  to: string;
  receiptNo: string;
  receiptId: string;
  amountSatang: number;
  pdf: Uint8Array;
}) {
  return deliver(
    {
      to: input.to,
      subject: `ใบเสร็จรับเงิน ${input.receiptNo}`,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:480px;margin:auto">
        <h2 style="font-weight:500">ใบเสร็จรับเงิน</h2>
        <p>เลขที่ <b>${escapeHtml(input.receiptNo)}</b></p>
        <p>ยอดชำระ <b>${formatTHB(input.amountSatang)}</b></p>
        <p>แนบไฟล์ PDF ใบเสร็จรับเงินมากับอีเมลนี้แล้ว</p>
      </div>`,
      attachments: [
        {
          filename: `${input.receiptNo}.pdf`,
          content: Buffer.from(input.pdf),
          contentType: 'application/pdf',
        },
      ],
    },
    `receipt/manual/${input.receiptId}`,
    'ใบเสร็จ',
  );
}

/**
 * ใบกำกับภาษีเต็มรูปแบบ (HTML ในอีเมล + แนบไฟล์ PDF ถ้ามี) — ตรวจรูปแบบกับผู้ทำบัญชีก่อนใช้งานจริง
 * เรียกจาก: modules/invoices/tax-document.ts (สร้าง PDF ด้วย tax-pdf.ts แล้วส่งมาที่นี่)
 */
export async function sendTaxInvoiceEmail(inv: {
  id: string;
  invoice_no: string;
  buyer_name: string;
  buyer_tax_id: string;
  buyer_branch: string;
  buyer_address: string;
  email: string;
  seller: {
    seller_name: string;
    seller_tax_id: string;
    seller_branch: string;
    seller_address: string;
  };
  lines: { name: string; quantity: number; unit_price_satang: number }[];
  subtotal_satang: number;
  vat_rate: number;
  vat_satang: number;
  total_satang: number;
  issued_at: string;
}, pdf?: Uint8Array, deliveryKey = `tax-invoice/${inv.id}`) {
  const rows = inv.lines
    .map(
      (l) =>
        `<tr><td style="padding:6px 0">${escapeHtml(l.name)}</td><td style="text-align:center">${l.quantity}</td><td style="text-align:right">${formatTHB(Math.abs(l.unit_price_satang * l.quantity))}${l.unit_price_satang < 0 ? ' (ลด)' : ''}</td></tr>`,
    )
    .join('');
  const date = new Date(inv.issued_at).toLocaleDateString('th-TH', {
    dateStyle: 'long',
    timeZone: 'Asia/Bangkok',
  });
  return deliver(
    {
      to: inv.email,
      subject: `ใบกำกับภาษี/ใบเสร็จรับเงิน เลขที่ ${inv.invoice_no}`,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:640px;margin:auto">
        <h2 style="font-weight:500;margin:0">ใบกำกับภาษี / ใบเสร็จรับเงิน</h2>
        <p style="margin:4px 0">เลขที่ <b>${escapeHtml(inv.invoice_no)}</b> · วันที่ ${date}</p>
        <table style="width:100%;margin-top:16px;font-size:14px"><tr>
          <td style="vertical-align:top;width:50%"><b>ผู้ขาย</b><br>${escapeHtml(inv.seller.seller_name)}<br>เลขประจำตัวผู้เสียภาษี ${escapeHtml(inv.seller.seller_tax_id)} (${escapeHtml(inv.seller.seller_branch)})<br>${escapeHtml(inv.seller.seller_address)}</td>
          <td style="vertical-align:top"><b>ผู้ซื้อ</b><br>${escapeHtml(inv.buyer_name)}<br>เลขประจำตัวผู้เสียภาษี ${escapeHtml(inv.buyer_tax_id)} (${escapeHtml(inv.buyer_branch)})<br>${escapeHtml(inv.buyer_address)}</td>
        </tr></table>
        <table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:14px">
          <tr style="border-bottom:1px solid #f3e1e9"><th style="text-align:left">รายการ</th><th>จำนวน</th><th style="text-align:right">จำนวนเงิน</th></tr>${rows}
        </table>
        <table style="width:100%;margin-top:12px;font-size:14px">
          <tr><td>มูลค่าสินค้า/บริการ (ไม่รวม VAT)</td><td style="text-align:right">${formatTHB(inv.subtotal_satang)}</td></tr>
          <tr><td>ภาษีมูลค่าเพิ่ม ${inv.vat_rate}%</td><td style="text-align:right">${formatTHB(inv.vat_satang)}</td></tr>
          <tr><td><b>รวมทั้งสิ้น</b></td><td style="text-align:right"><b>${formatTHB(inv.total_satang)}</b></td></tr>
        </table>
        ${pdf ? '<p style="margin-top:16px;font-size:13px;color:#7a6470">แนบไฟล์ PDF ต้นฉบับมากับอีเมลนี้ เก็บไว้ใช้อ้างอิงได้</p>' : ''}
      </div>`,
      ...(pdf
        ? {
            attachments: [
              { filename: `${inv.invoice_no}.pdf`, content: Buffer.from(pdf), contentType: 'application/pdf' },
            ],
          }
        : {}),
    },
    deliveryKey,
    'ใบกำกับภาษี',
  );
}

/**
 * แจ้งลูกค้าว่าใบกำกับภาษีถูกยกเลิก (เรียกจาก taxService.void → modules/invoices/tax.service.ts)
 * บอกเลขที่ เหตุผลจากร้าน และลิงก์ไปขอใบใหม่ · ไม่ส่งเลขผู้เสียภาษี/ที่อยู่ซ้ำในอีเมล
 * คืน false = ยังไม่ตั้งค่าอีเมล (ไม่ได้ส่งจริง)
 */
export async function sendTaxInvoiceVoidedEmail(input: {
  invoiceId: string;
  invoiceNo: string;
  to: string;
  buyerName: string;
  amountSatang: number;
  reason: string;
}) {
  const link = `${env().SITE_URL}/account/tax-invoices`;
  return deliver(
    {
      to: input.to,
      subject: `ยกเลิกใบกำกับภาษี เลขที่ ${input.invoiceNo}`,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:480px;margin:auto">
      <h2 style="font-weight:500">ใบกำกับภาษีถูกยกเลิก</h2>
      <p>ใบกำกับภาษี/ใบเสร็จรับเงิน เลขที่ <b>${escapeHtml(input.invoiceNo)}</b>
        ในนาม ${escapeHtml(input.buyerName)} ยอด ${formatTHB(input.amountSatang)} ถูกยกเลิกแล้ว และใช้อ้างอิงไม่ได้อีก</p>
      <p style="background:#fbeee4;padding:10px 12px;border-radius:8px">เหตุผลจากร้าน: ${escapeHtml(input.reason)}</p>
      <p>ขอใบใหม่จากรายการเติมเงินเดิมได้ที่หน้าใบกำกับภาษีของคุณ (จะได้เลขที่ใหม่)</p>
      <p><a href="${link}" style="color:#b83e78">ไปที่หน้าใบกำกับภาษี</a></p>
    </div>`,
    },
    `tax-invoice-void/${input.invoiceId}`,
    'แจ้งยกเลิกใบกำกับ',
  );
}

/**
 * แจ้งลูกค้าว่าสิทธิ์แอปพรีเมียมใกล้หมด (คิว outbox 'unit_expiring' → premium/premium.outbox.ts)
 * ไม่มีค่าความลับ: บอกแค่ชื่อสินค้า จอ และวันหมดอายุ แล้วลิงก์ไปหน้าสินค้าของฉันเพื่อต่ออายุ/ซื้อซ้ำ
 */
export async function sendExpiryReminder(input: {
  to: string;
  unitId: string;
  product: string;
  variant: string;
  slot: number | null;
  expiresAt: string;
}) {
  const when = new Date(input.expiresAt).toLocaleString('th-TH', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Asia/Bangkok',
  });
  const link = `${env().SITE_URL}/account/packages`;
  return deliver(
    {
      to: input.to,
      subject: `${input.product} ใกล้หมดอายุ`,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:480px;margin:auto">
      <h2 style="font-weight:500">สิทธิ์ใกล้หมดอายุแล้วค่ะ</h2>
      <p><b>${escapeHtml(input.product)}</b> · ${escapeHtml(input.variant)}${input.slot ? ` · จอ ${input.slot}` : ''}</p>
      <p>หมดอายุ <b>${when} น.</b></p>
      <p><a href="${link}" style="color:#b83e78">ต่ออายุหรือซื้อซ้ำ</a></p>
    </div>`,
    },
    // ต่ออายุแล้วหมดอีกรอบ = วันใหม่ → key ใหม่
    `expiring/${input.unitId}/${input.expiresAt.slice(0, 16)}`,
    'อีเมลแจ้งหมดอายุ',
  );
}

/** รายงานแอปพรีเมียมทางอีเมล (premium/premium.ops.ts) — ตัวเลขสรุป ไม่มีข้อมูลลูกค้าหรือค่าความลับ */
export async function sendPremiumReport(input: {
  to: string[];
  title: string;
  lines: [string, string][];
  key: string;
}) {
  const rows = input.lines
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 0">${escapeHtml(k)}</td><td style="text-align:right"><b>${escapeHtml(v)}</b></td></tr>`,
    )
    .join('');
  return deliver(
    {
      to: input.to,
      subject: input.title,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:520px;margin:auto">
      <h2 style="font-weight:500">${escapeHtml(input.title)}</h2>
      <table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>
      <p><a href="${env().SITE_URL}/admin/premium?tab=report" style="color:#b83e78">ดูรายงานเต็มในหลังบ้าน</a></p>
    </div>`,
    },
    `premium-report/${input.key}`,
    'รายงาน',
  );
}

/** ชนิดอีเมลบัญชีที่ API ส่งเอง (users/auth-email.ts) แทนตัวส่งของ Supabase ที่จำกัดจำนวนต่อชั่วโมง */
export type AuthEmailKind = 'confirm' | 'recovery' | 'exists' | 'invite';

const AUTH_EMAIL: Record<AuthEmailKind, { subject: string; title: string; body: string; button: string }> = {
  invite: {
    subject: 'คำเชิญเจ้าของร้าน VARINZXIFY',
    title: 'เปิดใช้งานบัญชีเจ้าของร้าน',
    body: 'ใช้ลิงก์นี้ครั้งเดียวเพื่อตั้งรหัสผ่านและเปิดการยืนยันสองขั้นตอน เก็บลิงก์ไว้เป็นความลับ',
    button: 'รับคำเชิญ',
  },
  confirm: {
    subject: 'ยืนยันอีเมลเพื่อเปิดใช้งานบัญชี',
    title: 'ยินดีต้อนรับค่ะ',
    body: 'กดปุ่มด้านล่างเพื่อยืนยันอีเมลและเข้าสู่ระบบ ลิงก์ใช้ได้ 1 ครั้งภายใน 24 ชั่วโมง',
    button: 'ยืนยันอีเมล',
  },
  recovery: {
    subject: 'ตั้งรหัสผ่านใหม่',
    title: 'ขอตั้งรหัสผ่านใหม่',
    body: 'กดปุ่มด้านล่างเพื่อตั้งรหัสผ่านใหม่ ลิงก์ใช้ได้ 1 ครั้งภายใน 1 ชั่วโมง',
    button: 'ตั้งรหัสผ่านใหม่',
  },
  exists: {
    subject: 'อีเมลนี้มีบัญชีอยู่แล้ว',
    title: 'คุณมีบัญชีอยู่แล้ว',
    body: 'มีคนพยายามสมัครด้วยอีเมลนี้ แต่อีเมลนี้มีบัญชีอยู่แล้ว เข้าสู่ระบบได้เลย หรือถ้าลืมรหัสผ่านให้กด "ลืมรหัสผ่าน" ที่หน้าเข้าสู่ระบบ',
    button: 'ไปหน้าเข้าสู่ระบบ',
  },
};

export async function sendRentalReminder(
  to: string, slug: string, due: string, amount: number, key: string,
) {
  const date = new Date(due).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });
  return deliver({
    to,
    subject: 'แจ้งต่ออายุร้าน ' + slug + '.vizmi.xyz',
    html: `<p>ค่าเช่าร้าน ${escapeHtml(slug)}.vizmi.xyz จำนวน ${(amount / 100).toFixed(2)} บาท ครบกำหนด ${date} น. ตามเวลาไทย</p>
      <p>หลังครบกำหนด 3 วัน ระบบจะพักรับคำสั่งซื้อใหม่จนกว่าจะต่ออายุ</p>
      <a href="https://rent.vizmi.xyz/rent">ตรวจบิลและต่ออายุ</a>`,
  }, 'rental/' + key, 'แจ้งต่ออายุ');
}

/**
 * อีเมลยืนยันสมัคร / ตั้งรหัสใหม่ / แจ้งว่ามีบัญชีแล้ว — ผ่าน deliver() (Resend หรือ SMTP ของร้าน)
 * ส่งไม่ผ่าน = โยนข้อผิดพลาดให้ผู้เรียกแจ้งลูกค้า · ยังไม่ตั้งค่าอีเมล = คืน false
 */
export async function sendAuthEmail(input: { to: string; kind: AuthEmailKind; link: string }) {
  const t = AUTH_EMAIL[input.kind];
  return deliver(
    {
      to: input.to,
      subject: t.subject,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:480px;margin:auto">
      <h2 style="font-weight:500">${t.title}</h2>
      <p>${t.body}</p>
      <p style="margin:24px 0"><a href="${escapeHtml(input.link)}" style="background:#b83e78;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none">${t.button}</a></p>
      <p style="font-size:12px;color:#8a7682">ถ้าคุณไม่ได้ทำรายการนี้ ไม่ต้องทำอะไร อีเมลนี้จะไม่มีผลกับบัญชีของคุณ</p>
    </div>`,
    },
    `auth/${input.kind}/${Date.now()}/${Math.random().toString(36).slice(2, 8)}`,
    'อีเมลบัญชี',
  );
}
