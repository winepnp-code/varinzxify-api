import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, type PDFFont, type PDFPage, rgb } from 'pdf-lib';

import type { TaxInvoice } from './types/invoice.type';

/**
 * สร้างไฟล์ PDF ใบเสร็จรับเงิน/ใบกำกับภาษี (A4) จากข้อมูลใบที่ออกแล้ว
 *   หน้าตาเหมือนหน้าเว็บ varinzxify-client/src/app/(main)/account/tax-invoices/[id]/page.tsx
 *   ฟอนต์ไทย Sarabun (สัญญาอนุญาต OFL) อยู่ที่ assets/fonts/ · next.config.ts แนบไฟล์ไปกับ build
 *   เรียกจาก: tax-document.ts (สร้าง → เก็บใน bucket tax-invoices → แนบอีเมล)
 * ไม่ดึงข้อมูลเอง (รับข้อมูลเข้ามา) → ทดสอบได้ใน tax-pdf.spec.ts
 */

/** ข้อมูลที่ใช้วาดใบ (ส่วนหนึ่งของ TaxInvoice) */
export type TaxPdfInput = Pick<
  TaxInvoice,
  | 'invoice_no'
  | 'buyer_name'
  | 'buyer_tax_id'
  | 'buyer_branch'
  | 'buyer_address'
  | 'buyer_phone'
  | 'seller'
  | 'lines'
  | 'subtotal_satang'
  | 'vat_rate'
  | 'vat_satang'
  | 'total_satang'
  | 'issued_at'
>;

/* ---------------------------------------------- จำนวนเงินเป็นตัวอักษรไทย */

const DIGITS = ['ศูนย์', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
const PLACES = ['', 'สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน'];

/** อ่านเลขไม่เกิน 6 หลัก · tail = เป็นส่วนท้ายของเลขที่ยาวกว่า (1 ตัวท้ายอ่าน "เอ็ด" เช่น 1,000,001) */
function readGroup(n: number, tail: boolean): string {
  if (n === 0) return '';
  const s = String(n);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const d = Number(s[i]);
    const place = s.length - i - 1;
    if (d === 0) continue;
    if (place === 1 && d === 1) out += 'สิบ';
    else if (place === 1 && d === 2) out += 'ยี่สิบ';
    else if (place === 0 && d === 1 && (s.length > 1 || tail)) out += 'เอ็ด';
    else out += DIGITS[d]! + PLACES[place]!;
  }
  return out;
}

/** อ่านจำนวนเต็มเป็นภาษาไทย (หลักล้านซ้อนได้ เช่น 1,000,000,000) */
function readInt(n: number, tail = false): string {
  if (n >= 1_000_000)
    return readInt(Math.floor(n / 1_000_000), tail) + 'ล้าน' + readGroup(n % 1_000_000, true);
  return readGroup(n, tail);
}

/** สตางค์ → ตัวอักษร เช่น 100000 → "หนึ่งพันบาทถ้วน" (ตรงกับ bahtText ฝั่งหน้าเว็บ lib/tax.ts) */
export function bahtText(satang: number): string {
  const abs = Math.abs(Math.round(satang));
  const baht = Math.floor(abs / 100);
  const st = abs % 100;
  return `${baht === 0 ? 'ศูนย์' : readInt(baht)}บาท${st === 0 ? 'ถ้วน' : readInt(st) + 'สตางค์'}`;
}

/* ---------------------------------------------- ตัวช่วยวาด */

const money = (satang: number) =>
  (satang / 100).toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

/** วันที่แบบไทย 11/12/2569 (เวลาไทย) */
const thaiDate = (iso: string) =>
  new Date(iso).toLocaleDateString('th-TH', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Bangkok',
  });

/** ตัดบรรทัดให้พอดีความกว้าง: ภาษาไทยไม่มีเว้นวรรค จึงตัดตามคำ (Intl.Segmenter) */
export function wrapText(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    const words = [...new Intl.Segmenter('th', { granularity: 'word' }).segment(para)].map((s) => s.segment);
    for (const w of words) {
      const next = line + w;
      if (line && font.widthOfTextAtSize(next, size) > width) {
        lines.push(line.trimEnd());
        line = w.trimStart();
      } else line = next;
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

/** โหลดไฟล์ฟอนต์ครั้งเดียวต่อ process (assets/fonts อยู่ในโฟลเดอร์ varinzxify-api) */
let fonts: { regular: Uint8Array; bold: Uint8Array } | null = null;
function fontBytes() {
  const dir = join(process.cwd(), 'assets', 'fonts');
  fonts ??= {
    regular: readFileSync(join(dir, 'Sarabun-Regular.ttf')),
    bold: readFileSync(join(dir, 'Sarabun-Bold.ttf')),
  };
  return fonts;
}

const INK = rgb(0.25, 0.16, 0.22); // สีตัวอักษรหลัก (เหมือนอีเมล #3f2a37)
const MUTED = rgb(0.45, 0.4, 0.44);
const PRIMARY = rgb(0.72, 0.24, 0.47); // สีหลักของร้าน (#b83e78)
const SOFT = rgb(0.99, 0.93, 0.96); // พื้นชมพูอ่อนของหัวตาราง/แถบยอดรวม
const LINE = rgb(0.9, 0.84, 0.88);

/* ---------------------------------------------- สร้างไฟล์ */

/** คืนไฟล์ PDF เป็น bytes (A4 หน้าเดียว · รายการยาวเกินหน้าขึ้นหน้าใหม่ให้) */
export async function buildTaxInvoicePdf(inv: TaxPdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  // ต้อง subset: แบบไม่ตัด pdf-lib ใส่ความกว้างเฉพาะตัวที่มีรหัสยูนิโค้ด → วรรณยุกต์แบบย่อ (uni0E48.small ฯลฯ)
  // ที่ฟอนต์สลับให้ตอนซ้อนบนสระบน ได้ความกว้างผิด เกิดช่องว่างกลางคำ เช่น "ชื่ อ"
  const regular = await doc.embedFont(fontBytes().regular, { subset: true });
  const bold = await doc.embedFont(fontBytes().bold, { subset: true });
  // วันที่สร้างในไฟล์ = วันออกใบ → สร้างซ้ำได้ไฟล์เนื้อหาเดิม
  const issued = new Date(inv.issued_at);
  doc.setTitle(`ใบเสร็จรับเงิน/ใบกำกับภาษี ${inv.invoice_no}`);
  doc.setAuthor(inv.seller.seller_name);
  doc.setCreator('varinzxify');
  doc.setProducer('varinzxify');
  doc.setCreationDate(issued);
  doc.setModificationDate(issued);

  const W = 595.28;
  const H = 841.89;
  const M = 40; // ขอบกระดาษ
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;

  /** เขียนข้อความ 1 บรรทัด (align right = ระบุขอบขวา x) */
  const text = (
    s: string,
    x: number,
    opts: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; right?: boolean } = {},
  ) => {
    const size = opts.size ?? 10;
    const font = opts.font ?? regular;
    const dx = opts.right ? font.widthOfTextAtSize(s, size) : 0;
    page.drawText(s, { x: x - dx, y, size, font, color: opts.color ?? INK });
  };

  /* หัวกระดาษ: ผู้ขาย (ซ้าย) · ชื่อเอกสาร + เลขที่ + วันที่ (ขวา) */
  const headTop = y;
  text(inv.seller.seller_name, M, { size: 15, font: bold, color: PRIMARY });
  y -= 18;
  text(inv.seller.seller_branch || 'สำนักงานใหญ่', M);
  y -= 14;
  for (const l of wrapText(inv.seller.seller_address, regular, 10, 280)) {
    text(l, M);
    y -= 14;
  }
  text(`เลขประจำตัวผู้เสียภาษี : ${inv.seller.seller_tax_id}`, M);
  const leftBottom = y;

  y = headTop;
  const R = W - M;
  text('ใบเสร็จรับเงิน/ใบกำกับภาษี', R, { size: 15, font: bold, color: PRIMARY, right: true });
  y -= 18;
  text('RECEIPT / TAX INVOICE', R, { color: MUTED, right: true });
  y -= 14;
  text('ต้นฉบับ / ORIGINAL', R, { color: MUTED, right: true });
  y -= 16;
  text(`เลขที่ : ${inv.invoice_no}`, R, { font: bold, right: true });
  y -= 14;
  text(`วันที่ : ${thaiDate(inv.issued_at)}`, R, { right: true });

  y = Math.min(y, leftBottom) - 14;
  page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 1, color: PRIMARY, opacity: 0.35 });
  y -= 22;

  /* ข้อมูลผู้ซื้อ */
  text('ข้อมูลลูกค้า / Customer Information', M, { size: 11, font: bold });
  y -= 16;
  text(`ชื่อผู้ซื้อ : ${inv.buyer_name}`, M);
  y -= 14;
  const addr = wrapText(`ที่อยู่ : ${inv.buyer_address}`, regular, 10, R - M);
  for (const l of addr) {
    text(l, M);
    y -= 14;
  }
  text(`เลขประจำตัวผู้เสียภาษี : ${inv.buyer_tax_id} (${inv.buyer_branch})`, M);
  y -= 14;
  if (inv.buyer_phone) {
    text(`โทร. ${inv.buyer_phone}`, M);
    y -= 14;
  }
  y -= 10;

  /* ตารางรายการ: ลำดับ · รายละเอียด · จำนวน · ราคา · มูลค่า */
  const col = { no: M + 8, name: M + 48, qty: 360, price: 460, total: R - 8 };
  const header = () => {
    page.drawRectangle({ x: M, y: y - 7, width: R - M, height: 22, color: SOFT });
    text('ลำดับ', col.no, { font: bold });
    text('รายละเอียด', col.name, { font: bold });
    text('จำนวน', col.qty, { font: bold, right: true });
    text('ราคา', col.price, { font: bold, right: true });
    text('มูลค่า', col.total, { font: bold, right: true });
    y -= 26;
  };
  header();
  inv.lines.forEach((l, i) => {
    const names = wrapText(l.name, regular, 10, col.qty - col.name - 50);
    // ไม่พอที่ในหน้านี้ → ขึ้นหน้าใหม่ + หัวตารางซ้ำ
    if (y - names.length * 14 < 220) {
      page = doc.addPage([W, H]);
      y = H - M;
      header();
    }
    text(String(i + 1), col.no);
    text(String(l.quantity), col.qty, { right: true });
    text(money(l.unit_price_satang), col.price, { right: true });
    text(money(l.unit_price_satang * l.quantity), col.total, { right: true });
    for (const n of names) {
      text(n, col.name);
      y -= 14;
    }
    y -= 4;
    page.drawLine({ start: { x: M, y: y + 6 }, end: { x: R, y: y + 6 }, thickness: 0.5, color: LINE });
  });
  y -= 12;
  // สรุปยอด + ช่องลงชื่อต้องอยู่หน้าเดียวกัน (ใช้ที่ราว 260pt จากล่าง)
  if (y < 260) {
    page = doc.addPage([W, H]);
    y = H - M;
  }

  /* สรุปยอด (ชิดขวา) */
  const sums: [string, string][] = [
    ['รวมเป็นเงิน', money(inv.total_satang)],
    ['ส่วนลด', '0.00'],
    ['มูลค่าก่อนภาษี', money(inv.subtotal_satang)],
    [`ภาษีมูลค่าเพิ่ม ${inv.vat_rate}%`, money(inv.vat_satang)],
  ];
  for (const [label, value] of sums) {
    text(label, 440, { right: true });
    text(value, col.total, { right: true });
    y -= 15;
  }
  y -= 6;
  page.drawRectangle({ x: M, y: y - 9, width: R - M, height: 28, color: SOFT });
  text('จำนวนเงินรวมทั้งสิ้น', M + 12, { size: 11, font: bold });
  text(`${money(inv.total_satang)} บาท`, col.total, { size: 13, font: bold, color: PRIMARY, right: true });
  y -= 30;
  text(`(${bahtText(inv.total_satang)})`, M);

  /* ช่องลงชื่อ + ท้ายกระดาษ */
  y = 120;
  const sign = (cx: number, label: string) => {
    page.drawLine({ start: { x: cx - 80, y }, end: { x: cx + 80, y }, thickness: 0.5, color: MUTED, dashArray: [2, 2] });
    const w = regular.widthOfTextAtSize(label, 10);
    page.drawText(label, { x: cx - w / 2, y: y - 16, size: 10, font: regular, color: MUTED });
  };
  sign(W / 4 + 10, 'ผู้รับสินค้า / บริการ');
  sign((W * 3) / 4 - 10, 'ผู้มีอำนาจลงนาม');
  y = 56;
  page.drawLine({ start: { x: M, y: y + 14 }, end: { x: R, y: y + 14 }, thickness: 0.5, color: LINE });
  const foot = `${inv.seller.seller_name} · Digital Products & Services · เอกสารออกโดยระบบคอมพิวเตอร์`;
  const fw = regular.widthOfTextAtSize(foot, 8);
  page.drawText(foot, { x: (W - fw) / 2, y, size: 8, font: regular, color: MUTED });

  return doc.save();
}
