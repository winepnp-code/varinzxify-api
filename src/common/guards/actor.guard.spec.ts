import { afterEach, describe, expect, it, vi } from 'vitest';

import { staffMfa } from './actor.guard';

// กติกาบังคับ 2FA พนักงาน (actor.guard.ts staffMfa) — ปิดได้เฉพาะตอนพัฒนาหรือใช้ Supabase จำลอง
describe('staffMfa', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('always requires 2FA on a production build against real Supabase', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('STAFF_REQUIRE_MFA', 'false');
    expect(staffMfa()).toBe(true);
  });

  it('can be turned off for a production build on the local emulator (e2e)', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('LOCAL_SUPABASE', 'true');
    vi.stubEnv('STAFF_REQUIRE_MFA', 'false');
    expect(staffMfa()).toBe(false);
  });

  it('stays on by default even on the emulator', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('LOCAL_SUPABASE', 'true');
    vi.stubEnv('STAFF_REQUIRE_MFA', '');
    expect(staffMfa()).toBe(true);
  });
});
