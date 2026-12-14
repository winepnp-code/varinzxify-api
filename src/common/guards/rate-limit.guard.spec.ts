import { afterEach, describe, expect, it, vi } from 'vitest';

import { rateLimit } from './rate-limit.guard';

vi.mock('../../shared/cache/redis', () => ({ getRedis: () => null }));

describe('rateLimit when Redis is unavailable', () => {
  afterEach(() => vi.unstubAllEnvs());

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
