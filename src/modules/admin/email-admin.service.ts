import { z } from 'zod';

import { requirePermission } from '../../common/guards/actor.guard';
import { errors } from '../../common/http/http';
import type { Actor } from '../../common/guards/actor.guard';
import { emailFrom, emailProvider, sendTestEmail } from '../../shared/mail/email.service';

/**
 * อีเมลถึงลูกค้า (หลังบ้าน → ตั้งค่า → อีเมลถึงลูกค้า · สิทธิ์ settings.manage)
 *   status = ช่องทางที่ใช้ (resend / smtp / ยังไม่ตั้ง) + ผู้ส่ง — ไม่คืนคีย์หรือรหัสผ่าน
 *   test   = ส่งอีเมลทดสอบ 1 ฉบับ → shared/mail/email.service.ts (deliver)
 * เรียกจาก: admin.controller.ts (GET /admin/email · POST /admin/email/test)
 */
export const emailTestInput = z.object({ to: z.email('อีเมลไม่ถูกต้อง').max(200) });

export const emailAdminService = {
  status(actor: Actor | null) {
    requirePermission(actor, 'settings.manage');
    const provider = emailProvider();
    return { provider, from: provider ? emailFrom() : null };
  },

  async test(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const { to } = emailTestInput.parse(input);
    let sent: boolean;
    try {
      sent = await sendTestEmail(to);
    } catch (err) {
      // ข้อความจากผู้ให้บริการ (เช่น ล็อกอิน SMTP ไม่ผ่าน) ไม่มีรหัสผ่าน → แสดงให้แอดมินแก้ได้
      throw errors.unprocessable('email_failed', err instanceof Error ? err.message.slice(0, 300) : 'ส่งอีเมลไม่สำเร็จ');
    }
    if (!sent)
      throw errors.unprocessable(
        'email_not_configured',
        'ยังไม่ได้ตั้งค่าอีเมล: ใส่ RESEND_API_KEY หรือ SMTP_HOST / SMTP_USER / SMTP_PASS ที่ API แล้วรีสตาร์ท',
      );
    return { ok: true, provider: emailProvider(), to };
  },
};
