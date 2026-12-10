import { beforeAll, describe, expect, it, vi } from 'vitest';

// ดักการส่งอีเมลของ Resend (ไม่ส่งจริง) → ตรวจเนื้อหาอีเมลที่ email.service.ts สร้าง
const sent: { payload: Record<string, string>; opts: Record<string, string> }[] = [];
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (payload: Record<string, string>, opts: Record<string, string>) => {
        sent.push({ payload, opts });
        return { error: null };
      },
    };
  },
}));

describe('email: แจ้งยกเลิกใบกำกับภาษี (sendTaxInvoiceVoidedEmail)', () => {
  beforeAll(() => {
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.EMAIL_FROM = 'Varinzxify <no-reply@shop.test>';
    process.env.SITE_URL = 'https://shop.test';
  });

  it('บอกเลขที่ + เหตุผล + ลิงก์ขอใบใหม่ และกันข้อความแปลก (HTML) จากช่องเหตุผล', async () => {
    const { sendTaxInvoiceVoidedEmail } = await import('./email.service');
    const ok = await sendTaxInvoiceVoidedEmail({
      invoiceId: 'inv-1',
      invoiceNo: 'INV2026-000001',
      to: 'buyer@shop.test',
      buyerName: 'บริษัท ฟ้าใส จำกัด',
      amountSatang: 120000,
      reason: 'ชื่อผิด <script>alert(1)</script>',
    });
    expect(ok).toBe(true);
    expect(sent).toHaveLength(1);
    const { payload, opts } = sent[0]!;
    expect(payload.to).toBe('buyer@shop.test');
    expect(payload.subject).toBe('ยกเลิกใบกำกับภาษี เลขที่ INV2026-000001');
    expect(payload.html).toContain('บริษัท ฟ้าใส จำกัด');
    expect(payload.html).toContain('https://shop.test/account/tax-invoices');
    expect(payload.html).toContain('&lt;script&gt;');
    expect(payload.html).not.toContain('<script>');
    // ส่งซ้ำ (กดซ้ำ/ลองใหม่) ใช้ key เดิม → Resend ไม่ส่งซ้ำ
    expect(opts.idempotencyKey).toBe('tax-invoice-void/inv-1');
  });
});
