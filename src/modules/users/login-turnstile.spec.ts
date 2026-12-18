import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAdminClient } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';
import { verifyTurnstile, verifyUsernameLogin } from './login-turnstile';
import { userService } from './user.service';

// ใช้คีย์สมมติและจำลอง Siteverify ทั้งหมด ไม่ติดต่อ Cloudflare หรือฐานข้อมูลจริง
vi.mock('../../config/env.validation', () => ({
  env: () => ({
    SITE_URL: 'https://shop.example.com',
    TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
  }),
}));
vi.mock('../../common/guards/rate-limit.guard', () => ({
  rateLimit: async () => ({ ok: true }),
  peekLimit: async () => ({ ok: true, remaining: 5, retryAfterSeconds: 0 }),
}));
vi.mock('../../database/supabase.service', () => ({ db: vi.fn() }));
vi.mock('../../database/supabase-admin', () => ({
  createAdminClient: vi.fn(),
}));

const siteverify = vi.fn();
const valid = { success: true, hostname: 'shop.example.com', action: 'login' };
const login = (captchaToken?: string) =>
  userService.loginWithUsername(
    { username: 'fixture', password: 'fixture', captchaToken },
    '127.0.0.1',
  );

describe('Turnstile สำหรับการเข้าสู่ระบบด้วยชื่อผู้ใช้', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', siteverify);
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'test-secret');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('ไม่ต้องเรียก Cloudflare เมื่อยังไม่ได้เปิดใช้งาน', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    await expect(verifyUsernameLogin()).resolves.toBeUndefined();
    expect(siteverify).not.toHaveBeenCalled();
  });

  it('เรียก API โดยข้ามวิดเจ็ตไม่ได้', async () => {
    await expect(login()).rejects.toMatchObject({
      status: 403,
      code: 'captcha_failed',
    });
    await expect(login('x'.repeat(2049))).rejects.toMatchObject({
      name: 'ZodError',
    });
    expect(siteverify).not.toHaveBeenCalled();
    expect(db).not.toHaveBeenCalled();
  });

  it.each([
    { ...valid, success: false },
    { ...valid, hostname: 'elsewhere.example.com' },
    { ...valid, action: 'register' },
    { success: true },
  ])('ปฏิเสธ token ที่ไม่ผ่านก่อนค้นหาบัญชี %j', async (result) => {
    siteverify.mockResolvedValueOnce(Response.json(result));
    await expect(login('fixture')).rejects.toMatchObject({ status: 403 });
    expect(db).not.toHaveBeenCalled();
  });

  it('หยุดก่อนตรวจรหัสผ่านหาก Cloudflare ไม่ตอบ', async () => {
    siteverify.mockRejectedValueOnce(new Error('timeout'));
    await expect(login('fixture')).rejects.toMatchObject({ status: 503 });
    expect(db).not.toHaveBeenCalled();
  });

  it('ส่ง token ไปตรวจครั้งเดียวและตรวจชื่อโฮสต์กับ action', async () => {
    siteverify.mockResolvedValueOnce(Response.json(valid));
    const signInWithPassword = vi.fn().mockResolvedValue({
      data: { session: { access_token: 'session', refresh_token: 'refresh' } },
    });
    const profile = {
      from: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi
        .fn()
        .mockResolvedValue({ data: { email: 'user@example.test' } }),
    };
    vi.mocked(db).mockReturnValue(profile as unknown as ReturnType<typeof db>);
    vi.mocked(createAdminClient).mockReturnValue({
      auth: { signInWithPassword },
    } as unknown as ReturnType<typeof createAdminClient>);
    await expect(login('fixture')).resolves.toEqual({
      access_token: 'session',
      refresh_token: 'refresh',
    });
    expect(signInWithPassword).toHaveBeenCalledWith({
      email: 'user@example.test',
      password: 'fixture',
    });
    expect(siteverify).toHaveBeenCalledTimes(1);
    const [url, options] = siteverify.mock.calls[0]!;
    expect(url).toBe(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    );
    expect(options.method).toBe('POST');
    expect(Object.fromEntries(options.body)).toEqual({
      secret: 'test-secret',
      response: 'fixture',
    });
  });
});

// สมัครสมาชิก/ลืมรหัสผ่านผ่าน API (auth-email.ts) ใช้ตัวตรวจเดียวกัน แต่ action ต้องตรงหน้าที่ใช้ token
describe('Turnstile สำหรับสมัครสมาชิกและลืมรหัสผ่าน', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', siteverify);
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'test-secret');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('accepts a token issued for the same action', async () => {
    siteverify.mockResolvedValue(
      Response.json({ ...valid, action: 'register' }),
    );
    await expect(verifyTurnstile('token', 'register')).resolves.toBeUndefined();
  });

  it('rejects a token issued for another action or missing', async () => {
    siteverify.mockResolvedValue(
      Response.json({ ...valid, action: 'register' }),
    );
    await expect(verifyTurnstile('token', 'recover')).rejects.toMatchObject({
      code: 'captcha_failed',
    });
    await expect(verifyTurnstile(undefined, 'register')).rejects.toMatchObject({
      code: 'captcha_failed',
    });
  });

  it('is skipped when the shop has not configured Turnstile', async () => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    await expect(
      verifyTurnstile(undefined, 'recover'),
    ).resolves.toBeUndefined();
    expect(siteverify).not.toHaveBeenCalled();
  });
});
