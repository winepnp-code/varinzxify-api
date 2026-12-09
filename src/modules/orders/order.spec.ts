import { describe, expect, it } from 'vitest';

import { checkoutInput, orderLookup } from './dtos/order.dto';

describe('checkoutInput', () => {
  const base = {
    email: 'me@example.com',
    payment_method: 'promptpay',
    idempotency_key: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
    accept_terms: true,
  };

  it('ผ่านเมื่อข้อมูลครบ', () => {
    expect(checkoutInput.safeParse(base).success).toBe(true);
  });

  it('ต้องยอมรับเงื่อนไข', () => {
    expect(
      checkoutInput.safeParse({ ...base, accept_terms: false }).success,
    ).toBe(false);
  });

  it('ช่องคูปองว่างถือว่าไม่ใช้คูปอง', () => {
    expect(
      checkoutInput.parse({ ...base, coupon_code: '' }).coupon_code,
    ).toBeUndefined();
  });

  it('ไม่รับวิธีจ่ายที่ไม่รองรับ และไม่รับราคาจากหน้าเว็บ', () => {
    expect(
      checkoutInput.safeParse({ ...base, payment_method: 'cash' }).success,
    ).toBe(false);
    expect(
      checkoutInput.parse({ ...base, amount_satang: 1 }),
    ).not.toHaveProperty('amount_satang');
  });
});

describe('orderLookup', () => {
  it('แปลงเลขคำสั่งซื้อเป็นตัวพิมพ์ใหญ่', () => {
    expect(
      orderLookup.parse({ order_no: 'ko261208abc123', email: 'a@b.co' })
        .order_no,
    ).toBe('KO261208ABC123');
  });
  it('ปฏิเสธรูปแบบที่ไม่ใช่เลขคำสั่งซื้อ', () => {
    expect(
      orderLookup.safeParse({ order_no: "' or 1=1", email: 'a@b.co' }).success,
    ).toBe(false);
  });
});
