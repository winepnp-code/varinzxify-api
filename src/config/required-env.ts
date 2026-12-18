/**
 * ตัวแปรที่ API ขาดไม่ได้บนเซิร์ฟเวอร์จริง (ข้อ 11) — ตรวจตอนเปิดเซิร์ฟเวอร์จาก instrumentation.ts
 * ขาดตัวไหน = หยุดทำงานพร้อมบอกชื่อ (ไม่รันต่อด้วยค่าว่าง) · ตัวแปรของฟีเจอร์เสริมใช้ requireEnv() แทน (ตอบ 503 เฉพาะฟีเจอร์นั้น)
 * ค่าแต่ละตัว: [ชื่อที่ต้องมีอย่างน้อย 1 ชื่อ]
 */
const REQUIRED: string[][] = [
  ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'],
  ['SUPABASE_SERVICE_ROLE_KEY'],
  ['SITE_URL', 'NEXT_PUBLIC_SITE_URL'],
  // หน้าร้านใช้คีย์นี้ส่ง IP ลูกค้าจริงมา ไม่มี = ลูกค้าทุกคนถูกนับเป็น IP เดียว (โดนจำกัดพร้อมกัน)
  ['INTERNAL_API_KEY'],
  // ถอดรหัสข้อมูลส่งมอบ/รหัสผู้ให้บริการที่เก็บแบบเข้ารหัส
  ['INVENTORY_ENCRYPTION_KEY'],
];

/** เซิร์ฟเวอร์จริง = NODE_ENV=production (Vercel ตั้งให้) ยกเว้นตอน build และตอนตั้งใจใช้ฐานจำลอง LOCAL_SUPABASE=true */
export function isProductionServer(env = process.env) {
  return (
    env.NODE_ENV === 'production' &&
    env.NEXT_PHASE !== 'phase-production-build' &&
    env.LOCAL_SUPABASE !== 'true'
  );
}

export function missingRequiredEnv(env = process.env): string[] {
  return REQUIRED.filter((names) => !names.some((n) => env[n]?.trim())).map(
    (names) => names.join(' หรือ '),
  );
}

export function assertRequiredEnv(env = process.env) {
  if (!isProductionServer(env)) return;
  const missing = missingRequiredEnv(env);
  if (missing.length)
    throw new Error(
      `[env] หยุดเปิดเซิร์ฟเวอร์: ยังไม่ได้ตั้งค่า ${missing.join(', ')} (ดู varinzxify-api/.env.example)`,
    );
}
