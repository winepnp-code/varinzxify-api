import { beforeEach, expect, it, vi } from 'vitest';
import { authEmailService } from './auth-email';
import { pendingOwnerInvitation } from './owner-invitation';

const mocks = vi.hoisted(() => ({
  resetPasswordForEmail: vi.fn(),
  generateLink: vi.fn(),
  provider: vi.fn(),
  mail: vi.fn(),
  lookup: vi.fn(),
  limit: vi.fn(),
  getUser: vi.fn(),
  filter: vi.fn(),
}));
vi.mock('../../database/supabase-admin', () => ({
  isLocalSupabase: () => false,
}));
vi.mock('../../config/env.validation', () => ({
  env: () => ({ SITE_URL: 'https://store.example.test' }),
}));
vi.mock('../../common/guards/rate-limit.guard', () => ({
  rateLimit: mocks.limit,
}));
vi.mock('../../shared/mail/email.service', () => ({
  emailProvider: mocks.provider,
  sendAuthEmail: mocks.mail,
}));
vi.mock('../../database/supabase.service', () => ({
  db: () => ({
    auth: {
      resetPasswordForEmail: mocks.resetPasswordForEmail,
      admin: { getUserById: mocks.getUser, generateLink: mocks.generateLink },
    },
    from: () => ({
      select: () => {
        const builder = {
          eq: (key: string, value: string) => {
            mocks.filter(key, value);
            return builder;
          },
          gt: () => builder,
          maybeSingle: mocks.lookup,
        };
        return builder;
      },
    }),
  }),
}));

const email = 'owner@example.test';
const reset = () =>
  authEmailService.passwordReset(
    { email, redirectTo: 'https://invalid.example.test' },
    '127.0.0.1',
  );
beforeEach(() => {
  vi.resetAllMocks();
  mocks.limit.mockResolvedValue({ ok: true });
  mocks.lookup.mockResolvedValue({
    data: { id: 'mine', banned_at: null },
    error: null,
  });
  mocks.getUser.mockResolvedValue({
    data: { user: { id: 'mine', email_confirmed_at: null } },
  });
  mocks.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
  mocks.generateLink.mockResolvedValue({
    data: { properties: { hashed_token: 'test-only' } },
    error: null,
  });
  mocks.mail.mockResolvedValue(true);
});

it('ไม่มี SMTP ใช้บริการกู้บัญชีของ Supabase ส่งไปโดเมนร้านโดยไม่สร้างลิงก์ทิ้ง', async () => {
  expect(await reset()).toEqual({ status: 'email_sent' });
  expect(mocks.resetPasswordForEmail).toHaveBeenCalledWith(email, {
    redirectTo: 'https://store.example.test/reset-password',
  });
  expect(mocks.generateLink).not.toHaveBeenCalled();
  expect(mocks.mail).not.toHaveBeenCalled();
});
it('ร้านที่มีช่องทางอีเมลใช้ช่องทางเดิมเพียงครั้งเดียว', async () => {
  mocks.provider.mockReturnValue('smtp');
  expect(await reset()).toEqual({ status: 'email_sent' });
  expect(mocks.generateLink).toHaveBeenCalledWith({ type: 'recovery', email });
  expect(mocks.mail).toHaveBeenCalledTimes(1);
  expect(mocks.resetPasswordForEmail).not.toHaveBeenCalled();
});
it('จำกัดความถี่ก่อนหาอีเมลและไม่ส่งให้บัญชีระงับหรือไม่มีในระบบ', async () => {
  mocks.limit.mockResolvedValueOnce({ ok: false, retryAfterSeconds: 60 });
  await expect(reset()).rejects.toMatchObject({ status: 429 });
  expect(mocks.lookup).not.toHaveBeenCalled();
  for (const data of [null, { id: 'mine', banned_at: '2026-01-01' }]) {
    mocks.lookup.mockResolvedValueOnce({ data, error: null });
    expect(await reset()).toEqual({ status: 'email_sent' });
  }
  expect(mocks.resetPasswordForEmail).not.toHaveBeenCalled();
});
it('แสดงข้อจำกัดของช่องทางสำรองโดยไม่ส่งรายละเอียดภายใน', async () => {
  for (const [status, code] of [
    [429, 'email_rate_limited'],
    [502, 'email_send_failed'],
  ] as const) {
    mocks.resetPasswordForEmail.mockResolvedValueOnce({
      error: { status, message: 'internal' },
    });
    await expect(reset()).rejects.toMatchObject({ status, code });
  }
  expect(mocks.generateLink).not.toHaveBeenCalled();
});
it('แสดงขั้นตอนเปิด 2FA เฉพาะผู้ได้รับเชิญที่ยังรอรับสิทธิ์', async () => {
  const actor = {
    userId: 'mine',
    email,
    permissions: new Set<never>(),
    roles: [],
    mfaRequired: false,
  };
  expect(await pendingOwnerInvitation(actor)).toBe(false);
  expect(
    await pendingOwnerInvitation({
      ...actor,
      roles: ['super_admin'],
      invited: true,
    }),
  ).toBe(false);
  expect(mocks.lookup).not.toHaveBeenCalled();
  expect(await pendingOwnerInvitation({ ...actor, invited: true })).toBe(true);
  expect(mocks.filter).toHaveBeenCalledWith('user_id', 'mine');
  expect(mocks.filter).toHaveBeenCalledWith('email', email);
  expect(mocks.filter).toHaveBeenCalledWith('state', 'sent');
  mocks.lookup.mockResolvedValueOnce({ data: null, error: null });
  expect(await pendingOwnerInvitation({ ...actor, invited: true })).toBe(false);
});
