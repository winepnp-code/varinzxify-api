import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { buildReceiptPdf } from './receipt-pdf';

const sample = {
  receipt_no: 'VZX260101-ABC123',
  issued_at: '2027-01-04T08:00:00Z',
  buyer_name: 'คุณทดสอบ',
  buyer_email: 'buyer@example.com',
  seller: {
    seller_name: 'บริษัท วารินซ์ซิฟาย จำกัด',
    seller_tax_id: '0105567051084',
    seller_branch: 'สำนักงานใหญ่',
    seller_address: '717/55 กรุงเทพมหานคร 10510',
  },
  lines: [{ name: 'บริการดิจิทัล · รายเดือน', quantity: 1, amount_satang: 100000 }],
  total_satang: 100000,
};

describe('receipt PDF', () => {
  it('สร้างใบเสร็จ A4 ที่ดาวน์โหลดและอ่านกลับได้', async () => {
    const bytes = await buildReceiptPdf(sample);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getPage(0).getSize()).toMatchObject({ width: 595.28, height: 841.89 });
    expect(doc.getTitle()).toBe('ใบเสร็จรับเงิน VZX260101-ABC123');
  });

  it('รายการยาวขึ้นหน้าใหม่แทนการทับยอดรวม', async () => {
    const lines = Array.from({ length: 60 }, (_, index) => ({
      name: `บริการดิจิทัล รายการ ${index + 1}`,
      quantity: 1,
      amount_satang: 1000,
    }));
    const doc = await PDFDocument.load(await buildReceiptPdf({ ...sample, lines }));
    expect(doc.getPageCount()).toBeGreaterThan(1);
  });
});
