import { errors } from '../../common/http/http';
import { peekLimit, rateLimit } from '../../common/guards/rate-limit.guard';
import { securityLog } from '../../common/logger/security-log';

/**
 * ด่านกันสุ่มรหัสผ่าน (ใช้กับ POST /auth/login ใน user.service.ts)
 * - นับเฉพาะครั้งที่รหัสผิด: ต่อบัญชี 5 ครั้ง / 15 นาที · ต่อ IP 20 ครั้ง / 15 นาที (LIMITS ใน rate-limit.guard.ts)
 * - ระหว่างโดนล็อกตอบ 429 ทุกครั้ง แม้รหัสถูก (เช็กก่อนตรวจรหัสเสมอ)
 * - key ของบัญชี = อีเมลตัวพิมพ์เล็ก (ล็อกอินด้วยชื่อผู้ใช้ที่หาอีเมลเจอก็นับรวมที่อีเมลเดียวกัน)
 */
export async function assertLoginAllowed(account: string, ip: string) {
  const [byAccount, byIp] = await Promise.all([
    peekLimit('loginFail', account),
    peekLimit('loginFailIp', ip),
  ]);
  if (byAccount.ok && byIp.ok) return;
  securityLog('login_locked', {
    ip,
    account,
    detail: byAccount.ok ? 'ip' : 'account',
  });
  throw errors.tooMany(
    Math.max(byAccount.retryAfterSeconds, byIp.retryAfterSeconds),
  );
}

/** รหัสผิด 1 ครั้ง → นับทั้งบัญชีและ IP แล้วบันทึก log (ไม่บันทึกรหัสที่พิมพ์มา) */
export async function recordLoginFailure(account: string, ip: string) {
  await Promise.all([
    rateLimit('loginFail', account),
    rateLimit('loginFailIp', ip),
  ]);
  securityLog('login_failed', { ip, account });
}
