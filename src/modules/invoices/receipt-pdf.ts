import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, type PDFFont, type PDFPage, rgb } from 'pdf-lib';

import { bahtText, wrapText } from './tax-pdf';

export type ReceiptPdfInput = {
  receipt_no: string;
  issued_at: string;
  buyer_name: string;
  buyer_email: string;
  seller: {
    seller_name: string;
    seller_tax_id: string;
    seller_branch: string;
    seller_address: string;
  };
  lines: { name: string; quantity: number; amount_satang: number }[];
  total_satang: number;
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

const money = (satang: number) =>
  (satang / 100).toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

export async function buildReceiptPdf(receipt: ReceiptPdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const regular = await doc.embedFont(fontBytes().regular, { subset: true });
  const bold = await doc.embedFont(fontBytes().bold, { subset: true });
  const issued = new Date(receipt.issued_at);
  doc.setTitle(`ใบเสร็จรับเงิน ${receipt.receipt_no}`);
  doc.setAuthor(receipt.seller.seller_name);
  doc.setCreator('varinzxify');
  doc.setProducer('varinzxify');
  doc.setCreationDate(issued);
  doc.setModificationDate(issued);
  doc.setModificationDate(issued);

  const width = 595.28;
  const height = 841.89;
  const margin = 40;
  const ink = rgb(0.25, 0.16, 0.22);
  const muted = rgb(0.45, 0.4, 0.44);
  const primary = rgb(0.72, 0.24, 0.47);
  const line = rgb(0.9, 0.84, 0.88);
  let page: PDFPage = doc.addPage([width, height]);
  let y = height - margin;

  const drawText = (
    text: string,
    x: number,
    top: number,
    options: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; right?: boolean } = {},
  ) => {
    const size = options.size ?? 10;
    const font = options.font ?? regular;
    const dx = options.right ? font.widthOfTextAtSize(text, size) : 0;
    page.drawText(text, {
      x: x - dx,
      y: top - size,
      size,
      font,
      color: options.color ?? ink,
    });
  };

  const nextPage = () => {
    page = doc.addPage([width, height]);
    y = height - margin;
  };

  drawText(receipt.seller.seller_name, margin, y, { size: 15, font: bold, color: primary });
  y -= 20;
  drawText(receipt.seller.seller_branch || 'สำนักงานใหญ่', margin, y, { color: muted });
  y -= 15;
  for (const addressLine of wrapText(receipt.seller.seller_address, regular, 10, 290)) {
    drawText(addressLine, margin, y, { color: muted });
    y -= 14;
  }
  if (/^\d{13}$/.test(receipt.seller.seller_tax_id))
    drawText(`เลขประจำตัวผู้เสียภาษี : ${receipt.seller.seller_tax_id}`, margin, y, { color: muted });

  const right = width - margin;
  drawText('ใบเสร็จรับเงิน', right, height - margin, { size: 16, font: bold, color: primary, right: true });
  drawText('RECEIPT', right, height - margin - 21, { color: muted, right: true });
  drawText(`เลขที่ : ${receipt.receipt_no}`, right, height - margin - 39, { right: true });
  drawText(
    `วันที่ : ${issued.toLocaleDateString('th-TH', { dateStyle: 'long', timeZone: 'Asia/Bangkok' })}`,
    right,
    height - margin - 56,
    { right: true },
  );

  y = Math.min(y, height - margin - 82) - 18;
  page.drawLine({ start: { x: margin, y }, end: { x: right, y }, thickness: 1, color: line });
  y -= 22;
  drawText('ผู้ชำระเงิน', margin, y, { font: bold });
  y -= 16;
  drawText(receipt.buyer_name || 'ลูกค้าทั่วไป', margin, y);
  y -= 14;
  drawText(receipt.buyer_email, margin, y, { color: muted });
  y -= 28;

  const drawTableHeader = () => {
    page.drawRectangle({
      x: margin,
      y: y - 6,
      width: right - margin,
      height: 22,
      color: rgb(0.99, 0.93, 0.96),
    });
    drawText('รายการ', margin + 8, y, { font: bold });
    drawText('จำนวน', right - 120, y, { font: bold, right: true });
    drawText('จำนวนเงิน', right - 8, y, { font: bold, right: true });
    y -= 30;
  };
  drawTableHeader();

  for (const item of receipt.lines) {
    const itemLines = wrapText(item.name, regular, 10, 340);
    const rowHeight = Math.max(20, itemLines.length * 14);
    if (y - rowHeight < margin + 90) {
      nextPage();
      drawTableHeader();
    }
    itemLines.forEach((value, index) => drawText(value, margin + 8, y - index * 14));
    drawText(String(item.quantity), right - 120, y, { right: true });
    drawText(money(item.amount_satang), right - 8, y, { right: true });
    y -= rowHeight + 8;
    page.drawLine({ start: { x: margin, y }, end: { x: right, y }, thickness: 0.5, color: line });
    y -= 10;
  }

  if (y < margin + 115) nextPage();
  y -= 8;
  drawText('ยอดชำระทั้งสิ้น', right - 150, y, { font: bold });
  drawText(`${money(receipt.total_satang)} บาท`, right - 8, y, { size: 12, font: bold, color: primary, right: true });
  y -= 22;
  drawText(`(${bahtText(receipt.total_satang)})`, right - 8, y, { color: muted, right: true });

  return doc.save();
}
