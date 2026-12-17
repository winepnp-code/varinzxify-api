import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getRedis } from '../../shared/cache/redis';

import { rateLimit } from './rate-limit.guard';

vi.mock('../../shared/cache/redis', () => ({ getRedis: vi.fn(() => null) }));

// ตัวนับสำรองในฐานข้อมูล (rpc rate_limit_hit) — แต่ละเทสต์กำหนดผลเอง
const rpc = vi.fn();
vi.mock('../../database/supabase.service', () => ({ db: () => ({ rpc }) }));

beforeEach(() => {
  rpc.mockReset();
  vi.mocked(getRedis).mockReturnValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe('rateLimit when Redis is unavailable', () => {
  it('counts auth attempts in the database instead of blocking everyone', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    rpc.mockResolvedValue({
      data: [{ allowed: true, hits: 2, retry_after_seconds: 50 }],
      error: null,
    });

    await expect(rateLimit('auth', 'login:user')).resolves.toEqual({
      ok: true,
      remaining: 3,
      retryAfterSeconds: 0,
    });
    expect(rpc).toHaveBeenCalledWith('rate_limit_hit', {
      p_key: 'auth:login:user',
      p_limit: 5,
      p_window_seconds: 60,
    });
  });

  it('blocks auth once the database counter is over the limit', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    rpc.mockResolvedValue({
      data: [{ allowed: false, hits: 6, retry_after_seconds: 42 }],
      error: null,
    });

    await expect(rateLimit('auth', 'login:user')).resolves.toEqual({
      ok: false,
      remaining: 0,
      retryAfterSeconds: 42,
    });
  });

  it('fails closed for auth in production when the database counter also fails', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } });

    await expect(rateLimit('auth', 'login:user')).resolves.toEqual({
      ok: false,
      remaining: 0,
      retryAfterSeconds: 30,
    });
  });

  it('keeps local development usable when both counters are unavailable', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } });

    await expect(rateLimit('auth', 'login:user')).resolves.toEqual({
      ok: true,
      remaining: 5,
      retryAfterSeconds: 0,
    });
  });

  it('keeps non-auth buckets fail-open without touching the database', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    await expect(rateLimit('api', 'ip:127.0.0.1')).resolves.toEqual({
      ok: true,
      remaining: 60,
      retryAfterSeconds: 0,
    });
    expect(rpc).not.toHaveBeenCalled();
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

  it('falls back to the database counter if a Redis transaction command fails', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    rpc.mockResolvedValue({
      data: [{ allowed: false, hits: 6, retry_after_seconds: 40 }],
      error: null,
    });
    const redis = mockRedis('ready');
    redis.exec.mockResolvedValueOnce(transaction(new Error('failed')));
    await expect(rateLimit('auth', 'example', 2000)).resolves.toMatchObject({
      ok: false,
    });
  });
});
