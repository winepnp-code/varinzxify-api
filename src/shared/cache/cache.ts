import { getRedis } from './redis';

/** อ่านจาก Redis ก่อน ไม่มีค่อยโหลดแล้วเก็บไว้ ttl วินาที (Redis ล่ม = โหลดตรง) */
export async function cached<T>(
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>,
): Promise<T> {
  const redis = getRedis();
  if (redis) {
    try {
      const hit = await redis.get(key);
      if (hit) return JSON.parse(hit) as T;
    } catch (err) {
      console.error('[cache] read', err);
    }
  }
  const value = await load();
  if (redis) {
    redis
      .set(key, JSON.stringify(value), 'EX', ttlSeconds)
      .catch((err) => console.error('[cache] write', err));
  }
  return value;
}

export async function invalidate(pattern: string) {
  const redis = getRedis();
  if (!redis) return;
  const stream = redis.scanStream({ match: pattern, count: 100 });
  for await (const keys of stream as AsyncIterable<string[]>) {
    if (keys.length) await redis.del(...keys);
  }
}
