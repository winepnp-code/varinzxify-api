import { once } from 'node:events';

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

const REDIS_UNAVAILABLE_RETRY_SECONDS = 30;
let connecting: Promise<unknown> | undefined;

/**
 * production ต้องหยุดงาน auth เมื่อ Redis ใช้งานไม่ได้ เพราะไม่มีตัวกัน brute-force
 * local/test ยังทำงานต่อได้เพื่อให้พัฒนาและรัน integration test โดยไม่ต้องมี Redis
 */
function unavailable(bucket: keyof typeof LIMITS): RateLimitResult {
  const failClosed = bucket === 'auth' && process.env.NODE_ENV === 'production';
  return failClosed
    ? {
        ok: false,
        remaining: 0,
        retryAfterSeconds: REDIS_UNAVAILABLE_RETRY_SECONDS,
      }
    : { ok: true, remaining: LIMITS[bucket].limit, retryAfterSeconds: 0 };
}

/**
 * Sliding window ด้วย sorted set: เก็บ timestamp ของแต่ละคำขอในหน้าต่างเวลา
 * Redis ล่ม: auth ใน production fail-closed; bucket อื่นและ local/test fail-open
 */
export async function rateLimit(
  bucket: keyof typeof LIMITS,
  identifier: string,
  now = Date.now(),
): Promise<RateLimitResult> {
  const { limit, windowSeconds } = LIMITS[bucket];
  const redis = getRedis();
  if (!redis || redis.status === 'reconnecting' || redis.status === 'close')
    return unavailable(bucket);

  const key = `rl:${bucket}:${identifier}`;
  const windowStart = now - windowSeconds * 1000;
  try {
    // getRedis() ใช้ client เดียวและไม่เข้าคิวตอนออฟไลน์ จึงให้คำขอแรกรอพร้อมกัน
    // ถ้าแคชเริ่มเชื่อมไว้แล้ว ให้รอ ready โดยไม่เปิดการเชื่อมต่อซ้ำ
    if (redis.status !== 'ready') {
      connecting ??= (
        redis.status === 'wait' || redis.status === 'end'
          ? redis.connect()
          : once(redis, 'ready', { signal: AbortSignal.timeout(2000) })
      ).finally(() => {
        connecting = undefined;
      });
      await connecting;
    }
    const results = await redis
      .multi()
      .zremrangebyscore(key, 0, windowStart)
      .zadd(key, now, `${now}:${Math.random().toString(36).slice(2, 8)}`)
      .zcard(key)
      .zrange(key, 0, 0, 'WITHSCORES')
      .pexpire(key, windowSeconds * 1000)
      .exec();

    // EXEC อาจสำเร็จแต่บางคำสั่งมี error อย่านับเป็นศูนย์แล้วปล่อยให้ลองรหัสผ่านต่อ
    if (!results || results.length !== 5 || results.some(([err]) => err))
      return unavailable(bucket);
    const count = Number(results[2]?.[1]);
    const oldest = Number((results[3]?.[1] as string[] | undefined)?.[1]);
    if (!Number.isInteger(count) || count < 1 || !Number.isFinite(oldest))
      return unavailable(bucket);
    const ok = count <= limit;
    return {
      ok,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: ok
        ? 0
        : Math.max(1, Math.ceil((oldest + windowSeconds * 1000 - now) / 1000)),
    };
  } catch {
    // ไม่บันทึก error object เพราะบาง client อาจใส่รายละเอียด connection ไว้ในข้อความ
    console.error('[rate-limit] redis unavailable', { bucket });
    return unavailable(bucket);
  }
}

export function clientIp(headers: Headers): string {
  return (
    headers.get('x-real-ip') ??
    headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}
