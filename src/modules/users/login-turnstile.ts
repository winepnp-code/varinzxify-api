import { AppError } from '../../common/http/http';
import { env } from '../../config/env.validation';

/** ชื่อ action ต้องตรงกับ useTurnstile() ฝั่งหน้าเว็บ (varinzxify-client/src/components/features/auth/turnstile.tsx) */
export type TurnstileAction = 'login' | 'register' | 'recover';

// งานที่ API ทำด้วย service role (Supabase ยกเว้น CAPTCHA ให้) ต้องตรวจ token ที่นี่เอง:
//   ล็อกอินด้วยชื่อผู้ใช้ · สมัครสมาชิกและลืมรหัสผ่าน (auth-email.ts) · ส่วนล็อกอินด้วยอีเมลให้ Supabase Auth ตรวจโดยตรง
// ไม่ได้ตั้ง TURNSTILE_SECRET_KEY = ไม่ตรวจ (ร้านที่ยังไม่เปิด Cloudflare)
export async function verifyTurnstile(
  token: string | undefined,
  action: TurnstileAction,
) {
  const { TURNSTILE_SECRET_KEY: secret, SITE_URL } = env();
  if (!secret) return;

  const denied = () =>
    new AppError(403, 'captcha_failed', 'กรุณายืนยันว่าคุณไม่ใช่บอตอีกครั้ง');
  if (!token) throw denied();

  let result: { success?: boolean; hostname?: string; action?: string };
  try {
    const response = await fetch(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      {
        method: 'POST',
        body: new URLSearchParams({ secret, response: token }),
        signal: AbortSignal.timeout(6000),
        cache: 'no-store',
      },
    );
    if (!response.ok) throw new Error();
    result = await response.json();
  } catch {
    throw new AppError(
      503,
      'captcha_unavailable',
      'ติดต่อระบบตรวจสอบบอตไม่ได้ กรุณาลองใหม่',
    );
  }

  if (
    result?.success !== true ||
    result.hostname !== new URL(SITE_URL).hostname ||
    result.action !== action
  )
    throw denied();
}

export const verifyUsernameLogin = (token?: string) =>
  verifyTurnstile(token, 'login');
