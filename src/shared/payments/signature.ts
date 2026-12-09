import { createHmac, timingSafeEqual } from 'node:crypto';

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[0-9a-f]+$/i.test(a)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * ตรวจลายเซ็น webhook ของ Omise
 * - ลายเซ็น = hex(HMAC-SHA256(key = base64decode(secret), message = `${timestamp}.${rawBody}`))
 * - ช่วงหมุนคีย์ header จะมี 2 ลายเซ็นคั่นด้วยจุลภาค ผ่านถ้าตรงอันใดอันหนึ่ง
 * - ปฏิเสธ timestamp ที่ห่างจากเวลาปัจจุบันเกิน tolerance (กัน replay)
 * เอกสาร: https://docs.omise.co/api-webhooks
 */
export function verifyOmiseSignature(input: {
  rawBody: string;
  signatureHeader: string | null;
  timestampHeader: string | null;
  secretBase64: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const { rawBody, signatureHeader, timestampHeader, secretBase64 } = input;
  if (!signatureHeader || !timestampHeader || !/^\d+$/.test(timestampHeader))
    return false;

  const tolerance = input.toleranceSeconds ?? 300;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestampHeader)) > tolerance) return false;

  const expected = createHmac('sha256', Buffer.from(secretBase64, 'base64'))
    .update(`${timestampHeader}.${rawBody}`)
    .digest('hex');

  return signatureHeader
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .some((candidate) => safeEqualHex(candidate, expected));
}

/** ลายเซ็นที่ varinzxify ส่งไปพร้อม webhook ของร้านค้า: `t=<unix>,v1=<hex>` */
export function signMerchantWebhook(
  secret: string,
  rawBody: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const v1 = createHmac('sha256', secret)
    .update(`${nowSeconds}.${rawBody}`)
    .digest('hex');
  return `t=${nowSeconds},v1=${v1}`;
}

/** ให้ร้านค้าใช้ตรวจ webhook จาก varinzxify (ใส่ไว้ในเอกสาร API ด้วย) */
export function verifyMerchantWebhook(input: {
  secret: string;
  rawBody: string;
  header: string | null;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  if (!input.header) return false;
  const parts = Object.fromEntries(
    input.header.split(',').map((p) => {
      const [k, ...rest] = p.split('=');
      return [k?.trim(), rest.join('=').trim()];
    }),
  ) as Record<string, string | undefined>;
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1 || !/^\d+$/.test(t)) return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(t)) > (input.toleranceSeconds ?? 300)) return false;
  const expected = createHmac('sha256', input.secret)
    .update(`${t}.${input.rawBody}`)
    .digest('hex');
  return safeEqualHex(v1.toLowerCase(), expected);
}
