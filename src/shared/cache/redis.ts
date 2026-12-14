import { Redis } from 'ioredis';

import { env } from '../../config/env.validation';

const globalForRedis = globalThis as unknown as { vzxRedis?: Redis | null };

/** คืน null เมื่อไม่ได้ตั้ง REDIS_URL — rate-limit.guard ตัดสิน fail-open/closed ตาม bucket */
export function getRedis(): Redis | null {
  if (globalForRedis.vzxRedis !== undefined) return globalForRedis.vzxRedis;
  if (!env().REDIS_URL) {
    globalForRedis.vzxRedis = null;
    return null;
  }
  const redis = new Redis(env().REDIS_URL!, {
    lazyConnect: true,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
    connectTimeout: 2_000,
    commandTimeout: 1000,
  });
  redis.on('error', (err) => console.error('[redis]', err.message));
  globalForRedis.vzxRedis = redis;
  return redis;
}
