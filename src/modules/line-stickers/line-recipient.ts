import { z } from 'zod';

import { AppError, errors } from '../../common/http/http';
import { requireEnv } from '../../config/env.validation';
import { decryptSecret, encryptSecret } from '../../shared/security/services/crypto.service';
import { LINE_CONTACT_CODE, normalizeLineFriendLink, validLineGiftMessage } from '../../shared/validators/line-recipient';
import { lineChecksAtDelivery, lineGiftProductCode, lineGiftShop } from './line-product';

export const presentMessage = z.string().trim().refine(validLineGiftMessage, 'ข้อความของขวัญต้องไม่เกิน 120 ตัวอักษรและไม่มีลิงก์หรือชื่อโดเมน');
const friendLink = z.string().trim().max(128).transform(normalizeLineFriendLink).pipe(z.string());
const checkInput = z.object({
  product_code: lineGiftProductCode,
  method: z.enum(['link', 'contact']),
  recipient: z.string().trim().min(1).max(128),
});
const providerResult = z.object({
  eligible: z.boolean(),
  display_name: z.string().trim().min(1).max(200).optional(),
  picture_url: z.string().max(2048).nullish(),
  delivery_recipient: friendLink.optional(),
});
const proof = z.object({
  purpose: z.literal('line-recipient-check'), user_id: z.uuid(), product_code: lineGiftProductCode,
  recipient: friendLink, expires: z.number().int(),
});
const giftDelivery = z.object({ recipient: friendLink, present_message: presentMessage });
const validityMs = 10 * 60 * 1000;

function httpsUrl(value?: string | null) {
  const url = URL.parse(value?.trim() ?? '');
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}

function verifierConfig() {
  const url = httpsUrl(process.env.LINE_RECIPIENT_VERIFY_URL);
  const token = process.env.LINE_RECIPIENT_VERIFY_TOKEN?.trim();
  if (!url || !token || url.hash || /\/partner\/order\/?$/i.test(url.pathname)) return null;
  const bot = httpsUrl(process.env.LINE_RECIPIENT_CONTACT_BOT_URL);
  const contactBot = bot && ['line.me', 'lin.ee'].includes(bot.host) ? bot.href : null;
  return { url: url.href, token, contactBot };
}

export function lineRecipientCapabilities(code?: string) {
  const config = verifierConfig();
  if (code && (lineChecksAtDelivery(code) || (!config && lineGiftShop(code) === 'stickershop'))) {
    return { available: true, contact_bot_url: null, mode: 'friend_link_at_delivery' as const };
  }
  return { available: config !== null, contact_bot_url: config?.contactBot ?? null, mode: 'verified' as const };
}

const unavailable = () => new AppError(503, 'line_recipient_unavailable', 'ระบบตรวจสอบผู้รับ LINE ยังไม่พร้อม กรุณาลองใหม่ภายหลัง');
const notEligible = () => errors.unprocessable('line_recipient_not_eligible', 'ไม่พบผู้รับหรือผู้รับรับสินค้านี้ไม่ได้ กรุณาตรวจสอบข้อมูล LINE');
const invalidProof = () => errors.conflict('line_recipient_check_required', 'กรุณาตรวจสอบชื่อผู้รับ LINE อีกครั้งก่อนชำระเงิน');

/** ตรวจชื่อผ่าน API ที่ร้านได้รับสิทธิ์โดยเฉพาะ คำขอนี้ไม่สร้างออเดอร์หรือเรียก API สั่งซื้อ */
export async function verifyLineRecipient(userId: string, input: unknown) {
  const check = checkInput.parse(input);
  if (lineChecksAtDelivery(check.product_code)) throw errors.badRequest('รายการนี้ใช้ลิงก์เพิ่มเพื่อนและตรวจผู้รับขณะจัดส่ง');
  const recipient = check.method === 'link'
    ? normalizeLineFriendLink(check.recipient)
    : LINE_CONTACT_CODE.test(check.recipient) ? check.recipient : null;
  if (!recipient) throw errors.badRequest('กรุณาใช้ลิงก์เพิ่มเพื่อน LINE หรือรหัสคอนแทคที่ถูกต้อง');
  const config = verifierConfig();
  if (!config || (check.method === 'contact' && !config.contactBot)) throw unavailable();

  const response = await fetch(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ shop_id: lineGiftShop(check.product_code), ...check, recipient }),
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
  }).catch(() => { throw unavailable(); });
  if (response.status === 404 || response.status === 422) throw notEligible();
  if (!response.ok) throw unavailable();
  const parsed = providerResult.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw unavailable();
  const profile = parsed.data;
  if (!profile.eligible) throw notEligible();
  if (!profile.display_name || !profile.delivery_recipient ||
      (check.method === 'link' && recipient !== profile.delivery_recipient)) throw unavailable();

  const expires = Date.now() + validityMs;
  const token = encryptSecret(JSON.stringify({ purpose: 'line-recipient-check', user_id: userId,
    product_code: check.product_code, recipient: profile.delivery_recipient, expires }), requireEnv('INVENTORY_ENCRYPTION_KEY'));
  const picture = httpsUrl(profile.picture_url);
  return { display_name: profile.display_name, picture_url: picture?.host === 'profile.line-scdn.net' ? picture.href : null,
    recipient_token: token, expires_at: new Date(expires).toISOString() };
}

export function checkedLineRecipient(userId: string, productCode: string, token?: string) {
  if (!token || !/^v1:[\w-]+:[\w-]+:[\w-]+$/.test(token)) throw invalidProof();
  if (!verifierConfig()) throw unavailable();
  let claims: z.infer<typeof proof>;
  try {
    claims = proof.parse(JSON.parse(decryptSecret(token, requireEnv('INVENTORY_ENCRYPTION_KEY'))));
  } catch {
    throw invalidProof();
  }
  if (claims.user_id !== userId || claims.product_code !== productCode || claims.expires <= Date.now()) throw invalidProof();
  return claims.recipient;
}

/** เก็บข้อความพร้อมผู้รับในคิวเดิมและอ่านออเดอร์เดิมที่เก็บผู้รับอย่างเดียวได้ */
export function encryptLineDelivery(recipient: string, message?: string) {
  const value = message ? JSON.stringify({ recipient, present_message: message }) : recipient;
  return encryptSecret(value, requireEnv('INVENTORY_ENCRYPTION_KEY'));
}

export function decryptLineDelivery(payload: string): { recipient: string; present_message?: string } {
  const value = decryptSecret(payload, requireEnv('INVENTORY_ENCRYPTION_KEY'));
  return value.startsWith('{') ? giftDelivery.parse(JSON.parse(value)) : { recipient: value };
}
