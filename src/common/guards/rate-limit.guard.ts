import { getRedis } from '../../shared/cache/redis';

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export const LIMITS = {
  api: { limit: 60, windowSeconds: 60 },
  checkout: { limit: 10, windowSeconds: 60 },
  lineRecipient: { limit: 10, windowSeconds: 60 },
  auth: { limit: 5, windowSeconds: 60 },
  claim: { limit: 5, windowSeconds: 600 },
  secretary: { limit: 8, windowSeconds: 60 },
  /** การเขียนทั่วไปจากหน้าเว็บ (ตะกร้า รีวิว แจ้งปัญหา แลกรางวัล) */
  write: { limit: 30, windowSeconds: 60 },
  /** อัปโหลด/ส่งสลิป — กันการเดาหรือยิงซ้ำไปยังผู้ให้บริการตรวจสลิป (มีค่าใช้จ่ายต่อครั้ง) */
  slip: { limit: 6, windowSeconds: 600 },
  /** ลองโค้ดคูปอง — กันการสุ่มเดาโค้ด */
  coupon: { limit: 10, windowSeconds: 300 },
  /** ค้นรหัสยืนยันจากอีเมล (/code) — ทุกครั้งต่อ IMAP ของร้าน + กันสุ่มเดาอีเมล */
  mailcode: { limit: 6, windowSeconds: 60 },
} as const;

/**
 * Sliding window ด้วย sorted set: เก็บ timestamp ของแต่ละคำขอในหน้าต่างเวลา
 * Redis ล่มหรือไม่ได้ตั้งค่า → ปล่อยผ่าน (fail-open) แต่บันทึก error เพื่อไม่ให้ทั้งร้านล่มตาม
 */
export async function rateLimit(
  bucket: keyof typeof LIMITS,
  identifier: string,
  now = Date.now(),
): Promise<RateLimitResult> {
  const { limit, windowSeconds } = LIMITS[bucket];
  const redis = getRedis();
  if (!redis) return { ok: true, remaining: limit, retryAfterSeconds: 0 };

  const key = `rl:${bucket}:${identifier}`;
  const windowStart = now - windowSeconds * 1000;
  try {
    const results = await redis
      .multi()
      .zremrangebyscore(key, 0, windowStart)
      .zadd(key, now, `${now}:${Math.random().toString(36).slice(2, 8)}`)
      .zcard(key)
      .zrange(key, 0, 0, 'WITHSCORES')
      .pexpire(key, windowSeconds * 1000)
      .exec();

    const count = Number(results?.[2]?.[1] ?? 0);
    const oldest = Number(
      (results?.[3]?.[1] as string[] | undefined)?.[1] ?? now,
    );
    const ok = count <= limit;
    return {
      ok,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: ok
        ? 0
        : Math.max(1, Math.ceil((oldest + windowSeconds * 1000 - now) / 1000)),
    };
  } catch (err) {
    console.error('[rate-limit] fail-open', err);
    return { ok: true, remaining: limit, retryAfterSeconds: 0 };
  }
}

export function clientIp(headers: Headers): string {
  return (
    headers.get('x-real-ip') ??
    headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}
