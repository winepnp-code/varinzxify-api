import { beforeAll, describe, expect, it, vi } from 'vitest';

// ดัก SMTP (ไม่ส่งจริง) → ตรวจว่า email.service.ts ใช้ SMTP เมื่อไม่มี RESEND_API_KEY
const sent: Record<string, unknown>[] = [];
const transportOptions: Record<string, unknown>[] = [];
let failNext: string | null = null;
vi.mock('nodemailer', () => ({
  createTransport: (opts: Record<string, unknown>) => {
    transportOptions.push(opts);
    return {
      sendMail: async (msg: Record<string, unknown>) => {
        if (failNext) {
          const m = failNext;
          failNext = null;
          throw new Error(m);
        }
        sent.push(msg);
        return { messageId: msg.messageId };
      },
    };
  },
}));

describe('email ผ่าน SMTP (เช่น Gmail + รหัสผ่านแอป)', () => {
  beforeAll(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM; // ค่าตัวอย่าง → ใช้อีเมล SMTP เป็นผู้ส่ง
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_USER = 'shop@gmail.test';
    process.env.SMTP_PASS = 'app-pass-secret';
    process.env.SITE_URL = 'https://shop.test';
  });

  it('เลือก SMTP · ผู้ส่ง = อีเมล SMTP · ใบกำกับภาษีส่งถึงลูกค้า · Message-ID จาก key', async () => {
    const mail = await import('./email.service');
    expect(mail.emailProvider()).toBe('smtp');
    expect(mail.emailFrom()).toBe('varinzxify <shop@gmail.test>');
    const ok = await mail.sendTaxInvoiceVoidedEmail({
      invoiceId: 'inv-9',
      invoiceNo: 'INV2026-000009',
      to: 'buyer@shop.test',
      buyerName: 'คุณทดสอบ',
      amountSatang: 150000,
      reason: 'ชื่อผิด',
    });
    expect(ok).toBe(true);
    expect(transportOptions[0]).toMatchObject({ host: 'smtp.gmail.com', port: 465, secure: true });
    expect(sent[0]).toMatchObject({
      from: 'varinzxify <shop@gmail.test>',
      to: 'buyer@shop.test',
      subject: 'ยกเลิกใบกำกับภาษี เลขที่ INV2026-000009',
      messageId: '<tax-invoice-void.inv-9@gmail.test>',
    });
  });

  it('ใบกำกับภาษีแนบไฟล์ PDF (ระยะ 2 ← modules/invoices/tax-document.ts)', async () => {
    const mail = await import('./email.service');
    const pdf = new TextEncoder().encode('%PDF-1.7 test');
    const ok = await mail.sendTaxInvoiceEmail(
      {
        id: 'inv-10',
        invoice_no: 'INV2026-000010',
        buyer_name: 'บริษัท ลูกค้า จำกัด',
        buyer_tax_id: '1234567890121',
        buyer_branch: 'สำนักงานใหญ่',
        buyer_address: '99/1 กรุงเทพฯ 10110',
        email: 'buyer@shop.test',
        seller: { seller_name: 'ร้าน', seller_tax_id: '0105567051084', seller_branch: 'สำนักงานใหญ่', seller_address: 'กรุงเทพฯ' },
        lines: [{ name: 'Digital Services', quantity: 1, unit_price_satang: 100000 }],
        subtotal_satang: 93458,
        vat_rate: 7,
        vat_satang: 6542,
        total_satang: 100000,
        issued_at: '2026-12-11T08:00:00Z',
      },
      pdf,
    );
    expect(ok).toBe(true);
    const msg = sent.at(-1)!;
    expect(msg.subject).toBe('ใบกำกับภาษี/ใบเสร็จรับเงิน เลขที่ INV2026-000010');
    const files = msg.attachments as { filename: string; content: Buffer; contentType: string }[];
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ filename: 'INV2026-000010.pdf', contentType: 'application/pdf' });
    expect(files[0]!.content.toString()).toBe('%PDF-1.7 test');
  });

  it('ใบเสร็จ PDF ส่งตามคำขอลูกค้าและแนบไฟล์', async () => {
    const mail = await import('./email.service');
    const pdf = new TextEncoder().encode('%PDF-1.7 receipt');
    expect(
      await mail.sendReceiptDocumentEmail({
        to: 'buyer@shop.test',
        receiptNo: 'RCP-123',
        receiptId: 'order/123/request-1',
        amountSatang: 10000,
        pdf,
      }),
    ).toBe(true);
    const msg = sent.at(-1)!;
    expect(msg).toMatchObject({
      to: 'buyer@shop.test',
      subject: 'ใบเสร็จรับเงิน RCP-123',
    });
    const files = msg.attachments as { filename: string; content: Buffer; contentType: string }[];
    expect(files[0]).toMatchObject({ filename: 'RCP-123.pdf', contentType: 'application/pdf' });
    expect(files[0]!.content.toString()).toBe('%PDF-1.7 receipt');
  });

  it('ส่งไม่ผ่าน → โยนข้อผิดพลาด (ให้คิวลองใหม่) โดยไม่มีรหัสผ่านในข้อความ', async () => {
    const mail = await import('./email.service');
    failNext = 'Invalid login: 535 Username and Password not accepted';
    const err = await mail.sendTestEmail('owner@shop.test').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('Invalid login');
    expect((err as Error).message).not.toContain('app-pass-secret');
  });

  it('ใบเสร็จส่งไม่ผ่าน = ไม่ทำให้การซื้อพัง (log อย่างเดียว เหมือนเดิม)', async () => {
    const mail = await import('./email.service');
    failNext = 'Connection timeout';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      mail.sendOrderReceipt({ to: 'a@shop.test', orderNo: 'VZX1', orderId: 'o1', amountSatang: 100, items: [] }),
    ).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
