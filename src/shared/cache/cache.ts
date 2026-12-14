import { getRedis } from './redis';

const pending = new Map<string, Promise<unknown>>();

/** อ่านจาก Redis ก่อน ไม่มีค่อยโหลดแล้วเก็บไว้ ttl วินาที (Redis ล่ม = โหลดตรง) */
export async function cached<T>(
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>,
): Promise<T> {
  const existing = pending.get(key);
  if (existing) return existing as Promise<T>;

  const redis = getRedis();
  // คำขอคีย์เดียวกันรอผลเดียว ลดงานฐานข้อมูลขณะแคชหมดอายุหรือ Redis ขัดข้อง
  const request: Promise<T> = Promise.resolve().then(async () => {
    if (redis) {
      try {
        const hit = await redis.get(key);
        if (hit) return JSON.parse(hit) as T;
      } catch {
        // หน้าร้านยังอ่านจากต้นทางได้
      }
    }
    const value = await load();
    if (redis && pending.get(key) === request) {
      void redis
        .set(key, JSON.stringify(value), 'EX', ttlSeconds)
        .catch(() => undefined);
    }
    return value;
  });
  pending.set(key, request);
  try {
    return await request;
  } finally {
    if (pending.get(key) === request) pending.delete(key);
  }
}

export async function invalidate(pattern: string) {
  // ทุกคีย์ในระบบใช้ชื่อคีย์ตรงตัวหรือ wildcard ท้าย prefix เดียว
  const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : null;
  for (const key of pending.keys()) {
    if (prefix === null ? key === pattern : key.startsWith(prefix))
      pending.delete(key);
  }
  const redis = getRedis();
  if (!redis) return;
  try {
    const stream = redis.scanStream({ match: pattern, count: 100 });
    for await (const keys of stream as AsyncIterable<string[]>) {
      if (keys.length) await redis.del(...keys);
    }
  } catch {
    console.warn('[cache] invalidate unavailable');
  }
}
