import { z } from 'zod';

import { rateLimit } from '../../common/guards/rate-limit.guard';
import { AppError, errors } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { env } from '../../config/env.validation';
import { isLocalSupabase } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';
import {
  type AuthEmailKind,
  emailProvider,
  sendAuthEmail,
} from '../../shared/mail/email.service';
import { newPasswordRule, usernameRule } from '../../shared/validators/profile';

import { verifyTurnstile } from './login-turnstile';
import { usernameTaken } from './user.service';

/**
 * อีเมลบัญชีที่ API ส่งเอง: สมัครสมาชิก · ส่งอีเมลยืนยันซ้ำ · ลืมรหัสผ่าน
 * เดิมให้ Supabase ส่งเอง → ติดเพดานตัวส่งของ Supabase ("ระบบส่งอีเมลยืนยันถึงขีดจำกัด")
 * ใช้ Resend/SMTP ของร้านก่อนเสมอ ถ้ายังไม่ตั้งค่าให้ Supabase ส่งอีเมลกู้บัญชีโดยตรง
 * ลิงก์ชี้ไปหน้าเว็บ /auth/confirm (varinzxify-client/src/app/auth/confirm/route.ts) ซึ่งเรียก verifyOtp แล้วตั้ง session
 *
 * กันบอท/สแปม: จำกัดต่อ IP (bucket signup) และต่ออีเมลปลายทาง (bucket authEmail) ไม่มีเพดานรวมทั้งร้าน
 * ไม่บอกว่าอีเมลไหนมีบัญชี: resend / password-reset ตอบเหมือนกันทุกกรณี · สมัครซ้ำ = ส่งอีเมลแจ้ง "มีบัญชีแล้ว" ไปที่เจ้าของอีเมล
 */

/** ผลที่หน้าเว็บได้: dev_link มีเฉพาะโหมดพัฒนาบนเครื่อง (ไม่ส่งอีเมลจริง ให้กดลิงก์จากหน้าเว็บได้เลย) */
export interface AuthEmailResult {
  status: 'email_sent';
  dev_link?: string;
}

const emailField = z
  .email('อีเมลไม่ถูกต้อง')
  .max(200)
  .transform((v) => v.trim().toLowerCase());

const signupInput = z.object({
  email: emailField,
  password: newPasswordRule,
  username: usernameRule,
  referral_code: z.string().trim().max(40).optional(),
  captchaToken: z.string().trim().max(2048).optional(),
});
const emailOnly = z.object({ email: emailField });
const recoverInput = emailOnly.extend({
  captchaToken: z.string().trim().max(2048).optional(),
});

type LinkType = 'signup' | 'magiclink' | 'recovery';

/** ลิงก์ในอีเมล → หน้าเว็บ /auth/confirm (ใช้ SITE_URL ของ API เท่านั้น ไม่รับโดเมนจากผู้ใช้) */
function confirmUrl(hashedToken: string, type: LinkType) {
  const next = type === 'recovery' ? '/reset-password' : '/account';
  const q = new URLSearchParams({ token_hash: hashedToken, type, next });
  return `${env().SITE_URL}/auth/confirm?${q}`;
}

/** กันบอท: ต่อ IP + ต่ออีเมลปลายทาง */
async function guard(ip: string, email: string) {
  const byIp = await rateLimit('signup', `ip:${ip}`);
  if (!byIp.ok) throw errors.tooMany(byIp.retryAfterSeconds);
  const byEmail = await rateLimit('authEmail', email);
  if (!byEmail.ok) throw errors.tooMany(byEmail.retryAfterSeconds);
}

/**
 * ส่งอีเมลผ่านช่องทางของร้าน
 * โหมดพัฒนาบนเครื่อง: ไม่ส่งจริง (กันอีเมลทดสอบเด้งกลับ) คืน dev_link ให้หน้าเว็บกดแทน
 * production ที่ยังไม่ตั้งค่าอีเมล = 503 ให้เจ้าของร้านรู้ทันที
 */
async function send(
  to: string,
  kind: AuthEmailKind,
  link: string,
): Promise<AuthEmailResult> {
  if (isLocalSupabase()) {
    // ลิงก์ในคำตอบ = ใครขอรีเซ็ตก็ได้ลิงก์เข้าบัญชีคนอื่น → ให้เฉพาะตอนพัฒนา (next dev) หรือเทสต์ที่ตั้ง AUTH_DEV_LINKS=true
    // (production build ที่ตั้ง LOCAL_SUPABASE=true เพื่อเดโม จะไม่ได้ลิงก์ · ตรวจความปลอดภัยข้อ 17)
    const showLink =
      process.env.NODE_ENV !== 'production' ||
      process.env.AUTH_DEV_LINKS === 'true';
    if (!showLink) return { status: 'email_sent' };
    console.info(`[auth-email] (โหมดพัฒนา ไม่ส่งจริง) ${kind} → ${to}: ${link}`);
    return { status: 'email_sent', dev_link: link };
  }
  if (!emailProvider())
    throw new AppError(
      503,
      'email_unavailable',
      'ระบบส่งอีเมลยังไม่พร้อม กรุณาติดต่อร้าน',
    );
  try {
    await sendAuthEmail({ to, kind, link });
  } catch (err) {
    logger.error('auth_email.send_failed', { kind, err });
    throw new AppError(
      502,
      'email_send_failed',
      'ส่งอีเมลไม่สำเร็จ กรุณาลองใหม่อีกครั้ง',
    );
  }
  return { status: 'email_sent' };
}

/** สร้างลิงก์ยืนยันด้วยสิทธิ์ service role (ไม่ส่งอีเมล ไม่ติดเพดานของ Supabase) */
async function makeLink(
  params:
    | {
        type: 'signup';
        email: string;
        password: string;
        data: Record<string, unknown>;
      }
    | { type: 'magiclink' | 'recovery'; email: string },
) {
  const res =
    params.type === 'signup'
      ? await db().auth.admin.generateLink({
          type: 'signup',
          email: params.email,
          password: params.password,
          options: { data: params.data },
        })
      : await db().auth.admin.generateLink({
          type: params.type,
          email: params.email,
        });
  return res;
}

/** หาเจ้าของอีเมล (profiles.email sync จาก auth.users ด้วย trigger) → สถานะยืนยัน/ระงับ */
async function accountOf(email: string) {
  const { data, error } = await db()
    .from('profiles')
    .select('id, banned_at')
    .eq('email', email)
    .maybeSingle();
  if (error) throw error;
  const row = data as { id: string; banned_at: string | null } | null;
  if (!row || row.banned_at) return null;
  const { data: auth, error: lookupError } = await db().auth.admin.getUserById(
    row.id,
  );
  if (lookupError && lookupError.status !== 404) throw lookupError;
  if (!auth.user) return null;
  return { confirmed: Boolean(auth.user.email_confirmed_at) };
}

export const authEmailService = {
  /**
   * POST /auth/signup — สมัครสมาชิกด้วยอีเมล (หน้าเว็บ register-form.tsx → server action registerAccount)
   * ชื่อผู้ใช้ซ้ำ = 409 · อีเมลมีบัญชีแล้ว = ตอบเหมือนสำเร็จ แต่ส่งอีเมลแจ้งเจ้าของอีเมลแทน (ไม่เปิดเผยว่ามีบัญชี)
   */
  async signup(input: unknown, ip: string): Promise<AuthEmailResult> {
    const data = signupInput.parse(input);
    // Cloudflare Turnstile (เปิดเมื่อตั้ง TURNSTILE_SECRET_KEY) → login-turnstile.ts
    await verifyTurnstile(data.captchaToken, 'register');
    await guard(ip, data.email);
    if (await usernameTaken(data.username))
      throw errors.conflict('username_taken', 'ชื่อผู้ใช้นี้มีคนใช้แล้ว');
    const res = await makeLink({
      type: 'signup',
      email: data.email,
      password: data.password,
      data: {
        username: data.username,
        ...(data.referral_code ? { referral_code: data.referral_code } : {}),
      },
    });
    if (res.error) {
      const msg = res.error.message;
      // มีบัญชีอยู่แล้ว (ยืนยันแล้ว) → แจ้งเจ้าของอีเมล
      if (/already|exists|registered/i.test(msg))
        return send(data.email, 'exists', `${env().SITE_URL}/login`);
      if (/password/i.test(msg))
        throw errors.unprocessable('weak_password', 'รหัสผ่านไม่ปลอดภัยพอ');
      if (/email/i.test(msg))
        throw errors.unprocessable(
          'email_address_invalid',
          'อีเมลนี้ใช้สมัครไม่ได้ กรุณาตรวจสอบการสะกด',
        );
      throw res.error;
    }
    return send(
      data.email,
      'confirm',
      confirmUrl(res.data.properties.hashed_token, 'signup'),
    );
  },

  /**
   * POST /auth/resend — ส่งอีเมลยืนยันอีกครั้ง (resend-confirmation.tsx)
   * ใช้ลิงก์ magiclink: กดแล้ว Supabase ยืนยันอีเมลให้และเข้าสู่ระบบทันที
   * ไม่มีบัญชี/ยืนยันแล้ว/ถูกระงับ = ไม่ส่ง แต่ตอบเหมือนกัน
   */
  async resend(input: unknown, ip: string): Promise<AuthEmailResult> {
    const { email } = emailOnly.parse(input);
    await guard(ip, email);
    const account = await accountOf(email);
    if (!account || account.confirmed) return { status: 'email_sent' };
    const res = await makeLink({ type: 'magiclink', email });
    if (res.error) throw res.error;
    return send(
      email,
      'confirm',
      confirmUrl(res.data.properties.hashed_token, 'magiclink'),
    );
  },

  /**
   * POST /auth/password-reset — ลืมรหัสผ่าน (หน้า /forgot-password → password-forms.tsx)
   * ไม่มีบัญชี/ถูกระงับ = ไม่ส่ง แต่ตอบเหมือนกัน
   */
  async passwordReset(input: unknown, ip: string): Promise<AuthEmailResult> {
    const { email, captchaToken } = recoverInput.parse(input);
    await verifyTurnstile(captchaToken, 'recover');
    await guard(ip, email);
    const account = await accountOf(email);
    if (!account) return { status: 'email_sent' };
    // เลือกช่องทางก่อนสร้างลิงก์ ป้องกันการสร้าง token แล้วส่งไม่ได้
    if (!isLocalSupabase() && !emailProvider()) {
      const site = new URL(env().SITE_URL);
      if (site.protocol !== 'https:') throw errors.forbidden();
      const { error } = await db().auth.resetPasswordForEmail(email, {
        redirectTo: new URL('/reset-password', site.origin).href,
      });
      if (error) {
        const code = error.code;
        if (error.status === 429 || code === 'over_email_send_rate_limit')
          throw new AppError(
            429,
            'email_rate_limited',
            'ส่งอีเมลถึงขีดจำกัด กรุณารอสักครู่แล้วลองใหม่',
          );
        if (code === 'user_not_found' || code === 'user_banned')
          return { status: 'email_sent' };
        logger.error('auth_email.recovery_failed', {
          code,
          status: error.status,
        });
        throw new AppError(
          502,
          'email_send_failed',
          'ส่งอีเมลไม่สำเร็จ กรุณาติดต่อร้าน',
        );
      }
      return { status: 'email_sent' };
    }
    const res = await makeLink({ type: 'recovery', email });
    if (res.error) throw res.error;
    return send(
      email,
      'recovery',
      confirmUrl(res.data.properties.hashed_token, 'recovery'),
    );
  },
};
