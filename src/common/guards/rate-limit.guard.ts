import { once } from 'node:events';

import { db } from '../../database/supabase.service';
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
  /** สมัครสมาชิก/ขอลิงก์อีเมลบัญชี ต่อ IP — กันบอทสมัครรัว (users/auth-email.ts) */
  signup: { limit: 10, windowSeconds: 600 },
  /** อีเมลบัญชีต่อ 1 อีเมลปลายทาง — กันยิงอีเมลใส่คนอื่น */
  authEmail: { limit: 3, windowSeconds: 600 },
  /** รหัสผ่านผิดต่อ 1 บัญชี (อีเมล/ชื่อผู้ใช้) — นับเฉพาะครั้งที่ผิด → users/login-guard.ts */
  loginFail: { limit: 5, windowSeconds: 900 },
  /** รหัสผ่านผิดต่อ 1 IP — นับเฉพาะครั้งที่ผิด → users/login-guard.ts */
  loginFailIp: { limit: 20, windowSeconds: 900 },
} as const;

const REDIS_UNAVAILABLE_RETRY_SECONDS = 30;
let connecting: Promise<unknown> | undefined;

/** bucket ที่ใช้ตัวนับในฐานข้อมูลเมื่อไม่มี Redis (ด่านกันสุ่มรหัส/กันสแปมอีเมล ต้องนับจริงเสมอ) */
const DB_FALLBACK = new Set<keyof typeof LIMITS>([
  'auth',
  'signup',
  'authEmail',
  'loginFail',
  'loginFailIp',
]);

/** bucket ที่ production ต้องปิด (fail-closed) เมื่อนับไม่ได้เลย เพราะเป็นด่านกันสุ่มรหัส */
const FAIL_CLOSED = new Set<keyof typeof LIMITS>(['auth', 'loginFail', 'loginFailIp']);

/**
 * production ต้องหยุดงาน auth เมื่อ Redis ใช้งานไม่ได้ เพราะไม่มีตัวกัน brute-force
 * local/test ยังทำงานต่อได้เพื่อให้พัฒนาและรัน integration test โดยไม่ต้องมี Redis
 */
function unavailable(bucket: keyof typeof LIMITS): RateLimitResult {
  const failClosed = FAIL_CLOSED.has(bucket) && process.env.NODE_ENV === 'production';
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
  // Redis ใช้ไม่ได้: bucket auth/signup/authEmail ใช้ตัวนับในฐานข้อมูลแทน (กันสุ่มรหัสได้ และไม่ปิดการเข้าสู่ระบบทั้งระบบ)
  const fallback = () =>
    DB_FALLBACK.has(bucket)
      ? dbRateLimit(bucket, identifier)
      : unavailable(bucket);
  if (!redis || redis.status === 'reconnecting' || redis.status === 'close')
    return fallback();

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
      return await fallback();
    const count = Number(results[2]?.[1]);
    const oldest = Number((results[3]?.[1] as string[] | undefined)?.[1]);
    if (!Number.isInteger(count) || count < 1 || !Number.isFinite(oldest))
      return await fallback();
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
    return fallback();
  }
}

/**
 * ตัวนับสำรองในฐานข้อมูล → rpc rate_limit_hit (migration 20270105002200_rate_limit_fallback.sql)
 * ฐานข้อมูลใช้ไม่ได้ด้วย → กลับไปใช้กติกาเดิม (production fail-closed)
 */
async function dbRateLimit(
  bucket: keyof typeof LIMITS,
  identifier: string,
): Promise<RateLimitResult> {
  const { limit, windowSeconds } = LIMITS[bucket];
  try {
    const { data, error } = await db().rpc('rate_limit_hit', {
      p_key: `${bucket}:${identifier}`,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });
    const row = (Array.isArray(data) ? data[0] : data) as {
      allowed: boolean;
      hits: number;
      retry_after_seconds: number;
    } | null;
    if (error || !row) throw error ?? new Error('empty');
    return {
      ok: row.allowed,
      remaining: Math.max(0, limit - Number(row.hits)),
      retryAfterSeconds: row.allowed ? 0 : Number(row.retry_after_seconds),
    };
  } catch {
    console.error('[rate-limit] database fallback unavailable', { bucket });
    return unavailable(bucket);
  }
}

/**
 * ดูว่าเกินโควตาแล้วหรือยัง "โดยไม่นับเพิ่ม" — ใช้กับด่านรหัสผิด (users/login-guard.ts)
 * ล็อกอินต้องเช็กก่อนตรวจรหัส แล้วค่อยนับเพิ่มด้วย rateLimit() เฉพาะครั้งที่รหัสผิด
 * Redis ใช้ไม่ได้ → อ่านตาราง rate_limit_hits ตรง (service role) · อ่านไม่ได้เลย → production ปิด (fail-closed)
 */
export async function peekLimit(
  bucket: keyof typeof LIMITS,
  identifier: string,
  now = Date.now(),
): Promise<RateLimitResult> {
  const { limit, windowSeconds } = LIMITS[bucket];
  const windowStart = now - windowSeconds * 1000;
  const result = (count: number, oldest: number): RateLimitResult => {
    const ok = count < limit;
    return {
      ok,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: ok
        ? 0
        : Math.max(1, Math.ceil((oldest + windowSeconds * 1000 - now) / 1000)),
    };
  };
  const redis = getRedis();
  // ตั้ง Redis ไว้แต่ยังไม่เชื่อม: เชื่อมก่อน (ตัวนับจริงอยู่ใน Redis ถ้าไปอ่านฐานข้อมูลจะนับขาด)
  if (redis && (redis.status === 'wait' || redis.status === 'end'))
    await redis.connect().catch(() => undefined);
  if (redis && redis.status === 'ready') {
    try {
      const key = `rl:${bucket}:${identifier}`;
      const res = await redis
        .multi()
        .zremrangebyscore(key, 0, windowStart)
        .zcard(key)
        .zrange(key, 0, 0, 'WITHSCORES')
        .exec();
      if (res && res.length === 3 && !res.some(([err]) => err)) {
        const count = Number(res[1]?.[1]);
        const oldest = Number((res[2]?.[1] as string[] | undefined)?.[1] ?? now);
        if (Number.isInteger(count)) return result(count, oldest);
      }
    } catch {
      console.error('[rate-limit] redis peek unavailable', { bucket });
    }
  }
  try {
    // ตัวนับสำรองใช้ key `${bucket}:${identifier}` แบบเดียวกับ rpc rate_limit_hit
    const { data, count, error } = await db()
      .from('rate_limit_hits')
      .select('hit_at', { count: 'exact' })
      .eq('key', `${bucket}:${identifier}`)
      .gte('hit_at', new Date(windowStart).toISOString())
      .order('hit_at', { ascending: true })
      .limit(1);
    if (error) throw error;
    const first = (data as { hit_at: string }[] | null)?.[0];
    return result(count ?? 0, first ? Date.parse(first.hit_at) : now);
  } catch {
    console.error('[rate-limit] database peek unavailable', { bucket });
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
