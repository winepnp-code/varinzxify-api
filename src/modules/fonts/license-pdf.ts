import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, type PDFFont, rgb } from 'pdf-lib';
import QRCode from 'qrcode';

import { wrapText } from '../invoices/tax-pdf';

/**
 * ใบรับรองสิทธิ์การใช้งานฟอนต์ (A4 แนวนอน) ← font.service.ts certificate()
 * ฟอนต์ Sarabun (OFL, assets/fonts/) ฝังแบบ subset เหมือนใบเสร็จ (invoices/receipt-pdf.ts)
 * QR → หน้าตรวจสอบสาธารณะ /fonts/verify/<token> ให้ลูกค้าของลูกค้าเช็กได้ว่าซื้อถูกลิขสิทธิ์
 */
export type LicensePdfInput = {
  license_no: string;
  issued_at: string;
  holder_name: string;
  font_name: string;
  bundle_name: string | null;
  tier: { name: string; usage: string | null; conditions: string | null; devices: number | null };
  store_name: string;
  verify_url: string;
};

let fonts: { regular: Uint8Array; bold: Uint8Array } | null = null;
function fontBytes() {
  const dir = join(process.cwd(), 'assets', 'fonts');
  fonts ??= {
    regular: readFileSync(join(dir, 'Sarabun-Regular.ttf')),
    bold: readFileSync(join(dir, 'Sarabun-Bold.ttf')),
  };
  return fonts;
}

const thaiDate = (iso: string) =>
  new Date(iso).toLocaleDateString('th-TH', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Bangkok',
  });

export async function buildLicensePdf(input: LicensePdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const regular = await doc.embedFont(fontBytes().regular, { subset: true });
  const bold = await doc.embedFont(fontBytes().bold, { subset: true });
  const issued = new Date(input.issued_at);
  doc.setTitle(`ใบรับรองสิทธิ์การใช้งานฟอนต์ ${input.license_no}`);
  doc.setAuthor(input.store_name);
  doc.setCreator('varinzxify');
  doc.setProducer('varinzxify');
  doc.setCreationDate(issued);
  doc.setModificationDate(issued);

  const width = 841.89;
  const height = 595.28;
  const page = doc.addPage([width, height]);
  const ink = rgb(0.25, 0.16, 0.12);
  const muted = rgb(0.45, 0.4, 0.38);
  const accent = rgb(0.72, 0.24, 0.47);
  const paper = rgb(0.99, 0.97, 0.94);

  // พื้นหลัง + กรอบคู่
  page.drawRectangle({ x: 0, y: 0, width, height, color: paper });
  page.drawRectangle({ x: 24, y: 24, width: width - 48, height: height - 48, borderColor: ink, borderWidth: 2.5 });
  page.drawRectangle({ x: 32, y: 32, width: width - 64, height: height - 64, borderColor: accent, borderWidth: 0.8 });

  // ตัดอักขระที่ Sarabun ไม่มี (อีโมจิ ภาษาอื่น) ออก ไม่งั้น pdf-lib โยน error ทั้งใบ
  const supported = new Set([...regular.getCharacterSet(), ...bold.getCharacterSet()]);
  const clean = (t: string) =>
    [...t]
      .filter((ch) => ch === ' ' || supported.has(ch.codePointAt(0)!))
      .join('')
      .replace(/\s{2,}/g, ' ')
      .trim();
  const center = (raw: string, top: number, size: number, font: PDFFont = regular, color = ink) => {
    const text = clean(raw);
    page.drawText(text, { x: (width - font.widthOfTextAtSize(text, size)) / 2, y: height - top - size, size, font, color });
  };
  const left = (raw: string, x: number, top: number, size: number, font: PDFFont = regular, color = ink) =>
    page.drawText(clean(raw), { x, y: height - top - size, size, font, color });

  center(input.store_name, 72, 12, regular, muted);
  center('ใบรับรองสิทธิ์การใช้งานฟอนต์', 96, 30, bold);
  center('Font License Certificate', 136, 14, regular, muted);

  center('ขอรับรองว่า', 176, 12, regular, muted);
  center(input.holder_name, 196, 26, bold, accent);
  center('ได้รับสิทธิ์ใช้งานฟอนต์', 238, 12, regular, muted);
  center(input.font_name, 258, 22, bold);
  if (input.bundle_name) center(`(จากชุด ${input.bundle_name})`, 288, 11, regular, muted);

  // รายละเอียดสิทธิ์ (ซ้าย) + QR (ขวา)
  const boxX = 80;
  const boxW = width - 160 - 150;
  let y = 318;
  left('ประเภทสิทธิ์', boxX, y, 11, bold, muted);
  left(input.tier.name, boxX + 110, y, 13, bold);
  y += 24;
  const rows: [string, string | null][] = [
    ['การใช้งาน', input.tier.usage],
    ['เงื่อนไข', input.tier.conditions],
    ['จำนวนเครื่อง', input.tier.devices ? `ติดตั้งได้ไม่เกิน ${input.tier.devices} เครื่อง` : null],
  ];
  for (const [label, value] of rows) {
    if (!value) continue;
    left(label, boxX, y, 11, bold, muted);
    for (const line of wrapText(clean(value), regular, 11, boxW - 110).slice(0, 3)) {
      left(line, boxX + 110, y, 11);
      y += 16;
    }
    y += 4;
  }
  left('ห้ามแจกจ่าย ขายต่อ หรือส่งต่อไฟล์ฟอนต์ (.ttf / .otf) ให้ผู้อื่น ทุกกรณี', boxX, Math.max(y + 6, 452), 10, regular, muted);

  // QR ตรวจสอบ (วาดจากตาราง module ของ qrcode โดยตรง ไม่ต้องแปลงเป็นรูป)
  const qr = QRCode.create(input.verify_url, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const qrBox = 118;
  const cell = qrBox / size;
  const qrX = width - 80 - qrBox;
  const qrTop = 318;
  for (let r = 0; r < size; r++)
    for (let c = 0; c < size; c++)
      if (qr.modules.get(r, c))
        page.drawRectangle({ x: qrX + c * cell, y: height - qrTop - (r + 1) * cell, width: cell + 0.2, height: cell + 0.2, color: ink });
  const scan = 'สแกนเพื่อตรวจสอบใบอนุญาต';
  left(scan, qrX + (qrBox - regular.widthOfTextAtSize(scan, 9)) / 2, qrTop + qrBox + 6, 9, regular, muted);

  // ท้ายใบ: เลขที่ + วันที่ออก
  left(`เลขที่ใบอนุญาต  ${input.license_no}`, 80, height - 86, 12, bold);
  const date = `ออกให้เมื่อ ${thaiDate(input.issued_at)}`;
  left(date, width - 80 - regular.widthOfTextAtSize(date, 12), height - 86, 12);
  return doc.save();
}
