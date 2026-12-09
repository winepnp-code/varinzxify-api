import { describe, expect, it } from 'vitest';

import {
  acceptSlip,
  createSlipOkVerifier,
  mapSlipOkError,
  maskedMatches,
  type NormalizedSlip,
  parseLooseSlip,
} from './slip';

const slip = (over: Partial<NormalizedSlip> = {}): NormalizedSlip => ({
  transRef: '016123456789ABC',
  amountSatang: 12900,
  transferredAt: new Date('2026-12-08T05:00:00Z'),
  sendingBank: '004',
  receiver: { name: 'นาย วรินทร์', account: 'xxx-x-x6789-x', proxy: null },
  raw: {},
  ...over,
});
const rule = {
  expectedAmountSatang: 12900,
  receiverAccounts: ['123-4-56789-0'],
  orderCreatedAt: new Date('2026-12-08T04:58:00Z'),
  maxAgeMinutes: 1440,
  now: new Date('2026-12-08T05:01:00Z'),
};

describe('maskedMatches', () => {
  it('เทียบเลขที่ถูกปิดบางหลัก', () => {
    expect(maskedMatches('xxx-x-x6789-x', '1234567890')).toBe(true);
    expect(maskedMatches('xxx-x-x9999-x', '1234567890')).toBe(false);
    expect(maskedMatches('xxx-xxx-7890', '0812347890')).toBe(true);
    expect(maskedMatches(null, '1234567890')).toBe(false);
    expect(maskedMatches('xxxxxxxxxx', '1234567890')).toBe(false); // ไม่เปิดเผยตัวเลขเลย = ไม่รับอัตโนมัติ
  });
});

describe('acceptSlip', () => {
  it('รับเมื่อทุกเงื่อนไขตรง', () =>
    expect(acceptSlip(slip(), rule)).toEqual({ ok: true }));
  it('ยอดไม่ตรง', () =>
    expect(acceptSlip(slip({ amountSatang: 12800 }), rule).ok).toBe(false));
  it('โอนเข้าบัญชีอื่น', () =>
    expect(
      acceptSlip(
        slip({
          receiver: { name: null, account: 'xxx-x-x1111-x', proxy: null },
        }),
        rule,
      ).ok,
    ).toBe(false));
  it('สลิปเก่าก่อนสร้างคำสั่งซื้อ (เอาสลิปเก่ามาใช้)', () =>
    expect(
      acceptSlip(
        slip({ transferredAt: new Date('2026-12-07T05:00:00Z') }),
        rule,
      ).ok,
    ).toBe(false));
  it('ไม่มีเวลาโอน', () =>
    expect(acceptSlip(slip({ transferredAt: null }), rule).ok).toBe(false));
  it('ร้านยังไม่ตั้งเลขบัญชี', () =>
    expect(
      acceptSlip(slip(), { ...rule, receiverAccounts: ['[เลขบัญชี]'] }).ok,
    ).toBe(false));
});

describe('SlipOK', () => {
  it('อ่านผลสำเร็จ', async () => {
    const fake = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            success: true,
            transRef: 'ABC',
            amount: 129,
            transTimestamp: '2026-12-08T12:00:00+07:00',
            receiver: { account: { value: 'xxx-x-x6789-x' } },
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const r = await createSlipOkVerifier({
      branchId: '1',
      apiKey: 'k',
      fetch: fake,
    }).verify({ image: new Blob(['x']), filename: 's.jpg' });
    expect(r.status).toBe('verified');
    if (r.status === 'verified') expect(r.slip.amountSatang).toBe(12900);
  });
  it('แปลงรหัสข้อผิดพลาด', () => {
    expect(mapSlipOkError(1010, 'กรุณาตรวจใหม่ใน 10 นาที').status).toBe(
      'retry_later',
    );
    expect(mapSlipOkError(1011, '').status).toBe('invalid');
    expect(mapSlipOkError(1004, '').status).toBe('unavailable');
  });
});

describe('parseLooseSlip', () => {
  it('ข้อมูลไม่ครบ = ไม่อนุมัติอัตโนมัติ', () =>
    expect(parseLooseSlip({ data: { foo: 1 } }).status).toBe('invalid'));
  it('อ่านรูปแบบ amount ซ้อน', () =>
    expect(
      parseLooseSlip({ data: { transRef: 'X', amount: { amount: 59 } } })
        .status,
    ).toBe('verified'));
});
