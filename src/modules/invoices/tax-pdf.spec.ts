import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { bahtText, buildTaxInvoicePdf } from './tax-pdf';

/** ไฟล์ PDF ใบกำกับภาษี (tax-pdf.ts) — สร้างได้ อ่านกลับได้ และจำนวนเงินเป็นตัวอักษรถูกต้อง */
const sample = {
  invoice_no: 'INV2026-000123',
  buyer_name: 'บริษัท ลูกค้าทดสอบ จำกัด',
  buyer_tax_id: '1234567890121',
  buyer_branch: 'สำนักงานใหญ่',
  buyer_address: '99/1 ถนนรามคำแหง แขวงหัวหมาก เขตบางกะปิ กรุงเทพมหานคร 10240',
  buyer_phone: '0822871698',
  seller: {
    seller_name: 'บริษัท วารินซ์ซิฟาย จำกัด',
    seller_tax_id: '0105567051084',
    seller_branch: 'สำนักงานใหญ่',
    seller_address: '717/55 กรุงเทพมหานคร 10510',
  },
  lines: [{ name: 'Online Game Top-up Services', quantity: 1, unit_price_satang: 100000 }],
  subtotal_satang: 93458,
  vat_rate: 7,
  vat_satang: 6542,
  total_satang: 100000,
  issued_at: '2026-12-11T08:00:00Z',
};

describe('tax invoice PDF', () => {
  it('bahtText อ่านจำนวนเงินภาษาไทย (รวม "เอ็ด" หลังหลักล้าน)', () => {
    expect(bahtText(100000)).toBe('หนึ่งพันบาทถ้วน');
    expect(bahtText(2150)).toBe('ยี่สิบเอ็ดบาทห้าสิบสตางค์');
    expect(bahtText(1101)).toBe('สิบเอ็ดบาทหนึ่งสตางค์');
    expect(bahtText(100000100)).toBe('หนึ่งล้านเอ็ดบาทถ้วน');
    expect(bahtText(150000000)).toBe('หนึ่งล้านห้าแสนบาทถ้วน');
    expect(bahtText(0)).toBe('ศูนย์บาทถ้วน');
  });

  it('สร้าง A4 ที่อ่านกลับได้ · ใส่ชื่อเอกสาร + วันที่ = วันออกใบ (สร้างซ้ำได้ไฟล์เดิม)', async () => {
    const bytes = await buildTaxInvoicePdf(sample);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeLessThan(200_000); // ตัดฟอนต์เหลือเฉพาะตัวที่ใช้
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getPage(0).getSize()).toMatchObject({ width: 595.28, height: 841.89 });
    expect(doc.getTitle()).toBe('ใบเสร็จรับเงิน/ใบกำกับภาษี INV2026-000123');
    expect(doc.getCreationDate()?.toISOString()).toBe('2026-12-11T08:00:00.000Z');
    expect(Buffer.from(await buildTaxInvoicePdf(sample)).equals(Buffer.from(bytes))).toBe(true);
  });

  it('รายการยาวเกินหน้า → ขึ้นหน้าใหม่ ไม่ทับช่องลงชื่อ', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => ({
      name: `Digital Services รายการที่ ${i + 1}`,
      quantity: 1,
      unit_price_satang: 2500,
    }));
    const doc = await PDFDocument.load(await buildTaxInvoicePdf({ ...sample, lines }));
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });
});
