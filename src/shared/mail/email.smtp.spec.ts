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
