import { logger } from './logger';

/**
 * บันทึกเหตุการณ์ด้านความปลอดภัย (ข้อ 8 ของการตรวจความปลอดภัย) → ออกทาง logger.ts เป็น JSON บรรทัดเดียว (Vercel Logs อ่านได้)
 * รับเฉพาะช่องที่อนุญาตด้านล่าง: ห้ามใส่รหัสผ่าน token คีย์ หรือข้อมูลบัตร
 * ค้นใน log ด้วย msg ขึ้นต้น "security."
 *
 * เรียกจาก: users/login-guard.ts (ล็อกอิน) · common/router/router.ts (401/403/429, เข้าหลังบ้าน) · orders (ราคาไม่ตรง)
 */
export type SecurityEvent =
  | 'login_failed'
  | 'login_success'
  | 'login_locked'
  | 'rate_limited'
  | 'admin_access'
  | 'unauthorized'
  | 'forbidden'
  | 'price_mismatch'
  | 'upload_rejected'
  | 'csrf_rejected';

export interface SecurityFields {
  ip?: string;
  userId?: string | null;
  /** อีเมลหรือชื่อผู้ใช้ที่พิมพ์มา (ตัดความยาว) */
  account?: string | null;
  method?: string;
  path?: string;
  /** รายละเอียดสั้นๆ ที่ไม่ใช่ความลับ เช่น ชื่อช่องที่ถูกส่งมา */
  detail?: string;
}

const clip = (v: string | null | undefined, n: number) =>
  typeof v === 'string' ? v.slice(0, n) : undefined;

export function securityLog(event: SecurityEvent, f: SecurityFields = {}) {
  const entry = {
    event,
    ip: clip(f.ip, 64),
    user_id: clip(f.userId, 64),
    account: clip(f.account, 120),
    method: clip(f.method, 8),
    path: clip(f.path, 160),
    detail: clip(f.detail, 160),
  };
  const level =
    event === 'login_success' || event === 'admin_access' ? 'info' : 'warn';
  logger[level](`security.${event}`, entry);
}

/** ชื่อช่องราคาที่หน้าเว็บไม่มีสิทธิ์ส่งมา (ราคาคิดจากฐานข้อมูลเท่านั้น) */
const PRICE_KEYS = [
  'price',
  'prices',
  'amount',
  'amount_satang',
  'price_satang',
  'unit_price',
  'unit_price_satang',
  'total',
  'total_satang',
  'subtotal',
  'discount',
  'discount_satang',
  'paid',
  'status',
];

/**
 * หน้าเว็บส่งราคา/สถานะการจ่ายมากับคำสั่งซื้อ → ไม่ใช้ค่านั้น (schema ตัดทิ้งอยู่แล้ว) แต่บันทึกไว้ว่ามีคนลองแก้ราคา
 * เรียกจาก: orders/order.service.ts (checkout) · premium buy-now
 */
export function logIgnoredPriceFields(
  input: unknown,
  f: Omit<SecurityFields, 'detail'>,
) {
  if (!input || typeof input !== 'object') return;
  const sent = Object.keys(input).filter((k) => PRICE_KEYS.includes(k));
  if (sent.length)
    securityLog('price_mismatch', { ...f, detail: `ignored:${sent.join(',')}` });
}
