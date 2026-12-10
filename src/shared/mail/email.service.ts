import { Resend } from 'resend';

import { env } from '../../config/env.validation';
import { formatTHB } from '../validators';

let resend: Resend | null | undefined;
function client() {
  resend ??= env().RESEND_API_KEY ? new Resend(env().RESEND_API_KEY) : null;
  return resend;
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
  const resend = client();
  if (!resend) {
    console.info(
      '[email] RESEND_API_KEY ไม่ได้ตั้งค่า ข้ามการส่งใบเสร็จ',
      input.orderNo,
    );
    return;
  }
  const link = `${env().SITE_URL}/orders?no=${encodeURIComponent(input.orderNo)}`;
  const rows = input.items
    .map(
      (i) =>
        `<tr><td style="padding:6px 0">${escapeHtml(i.name)}</td><td style="text-align:right">x${i.quantity}</td></tr>`,
    )
    .join('');

  const { error } = await resend.emails.send(
    {
      from: env().EMAIL_FROM,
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
    { idempotencyKey: `receipt/${input.orderId}` },
  );
  if (error) console.error('[email] ส่งใบเสร็จไม่สำเร็จ', error);
}

/** ใบกำกับภาษีเต็มรูปแบบ (HTML ในอีเมล) — ตรวจรูปแบบกับผู้ทำบัญชีก่อนใช้งานจริง */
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
}) {
  const resend = client();
  if (!resend) {
    console.info(
      '[email] RESEND_API_KEY ไม่ได้ตั้งค่า ข้ามการส่งใบกำกับภาษี',
      inv.invoice_no,
    );
    return false; // ไม่ได้ส่งจริง → ผู้เรียกต้องไม่บันทึกว่า "ส่งอีเมลแล้ว" (modules/invoices/tax.service.ts)
  }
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
  const { error } = await resend.emails.send(
    {
      from: env().EMAIL_FROM,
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
      </div>`,
    },
    { idempotencyKey: `tax-invoice/${inv.id}` },
  );
  if (error) throw new Error(`ส่งใบกำกับภาษีไม่สำเร็จ: ${error.message}`);
  return true;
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
  const resend = client();
  if (!resend) {
    console.info('[email] RESEND_API_KEY ไม่ได้ตั้งค่า ข้ามการแจ้งยกเลิกใบกำกับ', input.invoiceNo);
    return false;
  }
  const link = `${env().SITE_URL}/account/tax-invoices`;
  const { error } = await resend.emails.send(
    {
      from: env().EMAIL_FROM,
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
    { idempotencyKey: `tax-invoice-void/${input.invoiceId}` },
  );
  if (error) throw new Error(`แจ้งยกเลิกใบกำกับไม่สำเร็จ: ${error.message}`);
  return true;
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
  const resend = client();
  if (!resend) {
    console.info('[email] RESEND_API_KEY ไม่ได้ตั้งค่า ข้ามอีเมลแจ้งหมดอายุ');
    return false;
  }
  const when = new Date(input.expiresAt).toLocaleString('th-TH', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Asia/Bangkok',
  });
  const link = `${env().SITE_URL}/account/packages`;
  const { error } = await resend.emails.send(
    {
      from: env().EMAIL_FROM,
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
    { idempotencyKey: `expiring/${input.unitId}/${input.expiresAt.slice(0, 16)}` },
  );
  if (error) throw new Error(`ส่งอีเมลแจ้งหมดอายุไม่สำเร็จ: ${error.message}`);
  return true;
}

/** รายงานแอปพรีเมียมทางอีเมล (premium/premium.ops.ts) — ตัวเลขสรุป ไม่มีข้อมูลลูกค้าหรือค่าความลับ */
export async function sendPremiumReport(input: {
  to: string[];
  title: string;
  lines: [string, string][];
  key: string;
}) {
  const resend = client();
  if (!resend) {
    console.info('[email] RESEND_API_KEY ไม่ได้ตั้งค่า ข้ามรายงานทางอีเมล');
    return false;
  }
  const rows = input.lines
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 0">${escapeHtml(k)}</td><td style="text-align:right"><b>${escapeHtml(v)}</b></td></tr>`,
    )
    .join('');
  const { error } = await resend.emails.send(
    {
      from: env().EMAIL_FROM,
      to: input.to,
      subject: input.title,
      html: `<div style="font-family:Prompt,Arial,sans-serif;color:#3f2a37;max-width:520px;margin:auto">
      <h2 style="font-weight:500">${escapeHtml(input.title)}</h2>
      <table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>
      <p><a href="${env().SITE_URL}/admin/premium?tab=report" style="color:#b83e78">ดูรายงานเต็มในหลังบ้าน</a></p>
    </div>`,
    },
    { idempotencyKey: `premium-report/${input.key}` },
  );
  if (error) throw new Error(`ส่งรายงานไม่สำเร็จ: ${error.message}`);
  return true;
}
