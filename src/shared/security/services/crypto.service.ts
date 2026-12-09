import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/**
 * เข้ารหัสข้อมูลสำคัญ (บัญชี/รหัสที่ส่งมอบ) ด้วย AES-256-GCM
 * รูปแบบ: v1:<iv b64url>:<tag b64url>:<ciphertext b64url>
 * หมุนคีย์ได้โดยเพิ่ม v2 และถอดรหัสตาม prefix
 */
const VERSION = 'v1';

function loadKey(base64Key: string): Buffer {
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== 32)
    throw new Error('INVENTORY_ENCRYPTION_KEY ต้องเป็น 32 ไบต์ (base64)');
  return key;
}

export function encryptSecret(plaintext: string, base64Key: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', loadKey(base64Key), iv);
  const data = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  return [
    VERSION,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    data.toString('base64url'),
  ].join(':');
}

export function decryptSecret(payload: string, base64Key: string): string {
  const [version, iv, tag, data] = payload.split(':');
  if (version !== VERSION || !iv || !tag || !data)
    throw new Error('รูปแบบข้อมูลเข้ารหัสไม่ถูกต้อง');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    loadKey(base64Key),
    Buffer.from(iv, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(data, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
