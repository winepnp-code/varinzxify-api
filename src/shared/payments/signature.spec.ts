import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  signMerchantWebhook,
  verifyMerchantWebhook,
  verifyOmiseSignature,
} from './signature';

const secretBase64 = Buffer.from('super-secret-webhook-key').toString('base64');
const body = JSON.stringify({
  object: 'event',
  key: 'charge.complete',
  data: { id: 'chrg_test_1' },
});
const ts = '1765100000';

function sign(secretB64: string, timestamp: string, raw: string) {
  return createHmac('sha256', Buffer.from(secretB64, 'base64'))
    .update(`${timestamp}.${raw}`)
    .digest('hex');
}

describe('verifyOmiseSignature', () => {
  const base = {
    rawBody: body,
    timestampHeader: ts,
    secretBase64,
    nowSeconds: Number(ts),
  };

  it('ผ่านเมื่อลายเซ็นถูกต้อง', () => {
    expect(
      verifyOmiseSignature({
        ...base,
        signatureHeader: sign(secretBase64, ts, body),
      }),
    ).toBe(true);
  });

  it('ผ่านช่วงหมุนคีย์ (มี 2 ลายเซ็น)', () => {
    const old = sign(Buffer.from('old-key').toString('base64'), ts, body);
    expect(
      verifyOmiseSignature({
        ...base,
        signatureHeader: `${old},${sign(secretBase64, ts, body)}`,
      }),
    ).toBe(true);
  });

  it('ไม่ผ่านเมื่อ body ถูกแก้', () => {
    expect(
      verifyOmiseSignature({
        ...base,
        rawBody: `${body} `,
        signatureHeader: sign(secretBase64, ts, body),
      }),
    ).toBe(false);
  });

  it('ไม่ผ่านเมื่อ timestamp เก่าเกิน 5 นาที', () => {
    expect(
      verifyOmiseSignature({
        ...base,
        nowSeconds: Number(ts) + 301,
        signatureHeader: sign(secretBase64, ts, body),
      }),
    ).toBe(false);
  });

  it('ไม่ผ่านเมื่อไม่มี header', () => {
    expect(verifyOmiseSignature({ ...base, signatureHeader: null })).toBe(
      false,
    );
  });
});

describe('merchant webhook signature', () => {
  it('เซ็นแล้วตรวจกลับได้', () => {
    const header = signMerchantWebhook('whsec_123', body, 1000);
    expect(
      verifyMerchantWebhook({
        secret: 'whsec_123',
        rawBody: body,
        header,
        nowSeconds: 1000,
      }),
    ).toBe(true);
    expect(
      verifyMerchantWebhook({
        secret: 'wrong',
        rawBody: body,
        header,
        nowSeconds: 1000,
      }),
    ).toBe(false);
  });
});
