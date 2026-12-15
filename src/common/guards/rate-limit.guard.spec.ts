import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { getRedis } from '../../shared/cache/redis';

import { rateLimit } from './rate-limit.guard';

vi.mock('../../shared/cache/redis', () => ({ getRedis: vi.fn(() => null) }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('rateLimit when Redis is unavailable', () => {
  it('fails closed for auth in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    await expect(rateLimit('auth', 'login:user')).resolves.toEqual({
      ok: false,
      remaining: 0,
      retryAfterSeconds: 30,
    });
  });

  it('keeps local development usable without Redis', async () => {
    vi.stubEnv('NODE_ENV', 'development');

    await expect(rateLimit('auth', 'login:user')).resolves.toEqual({
      ok: true,
      remaining: 5,
      retryAfterSeconds: 0,
    });
  });

  it('keeps non-auth buckets fail-open when Redis is unavailable', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    await expect(rateLimit('api', 'ip:127.0.0.1')).resolves.toEqual({
      ok: true,
      remaining: 60,
      retryAfterSeconds: 0,
    });
  });
});

function transaction(count: number | Error): [Error | null, unknown][] {
  return [
    [null, 0],
    [null, 1],
    count instanceof Error ? [count, null] : [null, count],
    [null, ['entry', '1000']],
    [null, 1],
  ];
}

// จำลอง ioredis ที่ใช้ lazyConnect และปิด offline queue เหมือนระบบจริง
function mockRedis(status = 'wait') {
  const redis = Object.assign(new EventEmitter(), {
    status,
    connect: vi.fn(async () => {
      redis.status = 'connecting';
      await Promise.resolve();
      redis.status = 'ready';
    }),
    multi: vi.fn().mockReturnThis(),
    zremrangebyscore: vi.fn().mockReturnThis(),
    zadd: vi.fn().mockReturnThis(),
    zcard: vi.fn().mockReturnThis(),
    zrange: vi.fn().mockReturnThis(),
    pexpire: vi.fn().mockReturnThis(),
    exec: vi.fn(async () => {
      if (redis.status !== 'ready') throw new Error('offline');
      return transaction(1);
    }),
  });
  vi.mocked(getRedis).mockReturnValue(
    redis as unknown as ReturnType<typeof getRedis>,
  );
  return redis;
}

describe('rateLimit with Redis', () => {
  it('uses one connection for simultaneous first requests', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const redis = mockRedis();
    const first = rateLimit('auth', 'first', 1000);
    const second = rateLimit('auth', 'second', 1000);
    expect(redis.multi).not.toHaveBeenCalled();
    expect(
      (await Promise.all([first, second])).map((r) => r.remaining),
    ).toEqual([4, 4]);
    expect(redis.connect).toHaveBeenCalledTimes(1);
  });

  it('waits for an existing connection and enforces the sixth login attempt', async () => {
    const redis = mockRedis('connecting');
    redis.exec.mockResolvedValueOnce(transaction(6));
    const check = rateLimit('auth', 'example', 2000);
    expect(redis.multi).not.toHaveBeenCalled();
    redis.status = 'ready';
    redis.emit('ready');
    await expect(check).resolves.toEqual({
      ok: false,
      remaining: 0,
      retryAfterSeconds: 59,
    });
    expect(redis.connect).not.toHaveBeenCalled();
  });

  it('fails closed if a Redis transaction command fails', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const redis = mockRedis('ready');
    redis.exec.mockResolvedValueOnce(transaction(new Error('failed')));
    await expect(rateLimit('auth', 'example', 2000)).resolves.toMatchObject({
      ok: false,
    });
  });
});
