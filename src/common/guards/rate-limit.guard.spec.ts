import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rateLimit } from './rate-limit.guard';

vi.mock('../../shared/cache/redis', () => ({ getRedis: () => null }));

// ตัวนับสำรองในฐานข้อมูล (rpc rate_limit_hit) — แต่ละเทสต์กำหนดผลเอง
const rpc = vi.fn();
vi.mock('../../database/supabase.service', () => ({ db: () => ({ rpc }) }));

describe('rateLimit when Redis is unavailable', () => {
  beforeEach(() => rpc.mockReset());
  afterEach(() => vi.unstubAllEnvs());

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
