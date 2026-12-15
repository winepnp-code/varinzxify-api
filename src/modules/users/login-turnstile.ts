import { AppError } from '../../common/http/http';
import { env } from '../../config/env.validation';

// การล็อกอินด้วยชื่อผู้ใช้ใช้ service role ที่ Supabase ยกเว้น CAPTCHA
// จึงตรวจ token ที่นี่ก่อนค้นหาบัญชี ส่วนอีเมลให้ Supabase Auth ตรวจโดยตรง
export async function verifyUsernameLogin(token?: string) {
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
    result.action !== 'login'
  )
    throw denied();
}
