import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

export const memberUpdate = z.object({
  display_name: z.string().trim().min(1, 'กรุณากรอกชื่อ').max(60),
  email: z.email('อีเมลไม่ถูกต้อง').max(200),
  phone: z
    .string()
    .trim()
    .regex(/^0\d{8,9}$/, 'เบอร์โทรไม่ถูกต้อง')
    .nullish()
    .or(z.literal('').transform(() => null)),
});

export const memberPassword = z.object({
  password: z
    .string()
    .min(10, 'รหัสผ่านอย่างน้อย 10 ตัวอักษร')
    .max(72)
    .regex(/[A-Za-z]/, 'ต้องมีตัวอักษร')
    .regex(/\d/, 'ต้องมีตัวเลข'),
});

export const memberBan = z.object({
  reason: z.string().trim().min(3, 'กรุณาระบุเหตุผล').max(300),
});

/** ระงับตลอด (ประมาณ 100 ปี) — ปลดด้วย "none" */
const BAN_FOREVER = '876000h';

async function authUpdate(id: string, attrs: Record<string, unknown>) {
  const { error } = await db().auth.admin.updateUserById(id, attrs);
  if (!error) return;
  if (/already|exists/i.test(error.message))
    throw errors.conflict('email_taken', 'อีเมลนี้มีบัญชีอยู่แล้ว');
  if (/password/i.test(error.message))
    throw errors.unprocessable('weak_password', 'รหัสผ่านไม่ปลอดภัยพอ');
  throw error;
}

/** ห้ามแตะบัญชีพนักงานคนอื่นจากหน้าสมาชิก (จัดการที่หน้าพนักงานแทน) */
async function assertCustomerOnly(actor: Actor, id: string) {
  if (id === actor.userId)
    throw errors.unprocessable('self', 'แก้ไขบัญชีตัวเองที่หน้าบัญชีของฉันแทน');
  const { data } = await db()
    .from('user_roles')
    .select('role_code')
    .eq('user_id', id);
  // ลูกค้า/ตัวแทน (reseller) ไม่ใช่พนักงาน → แก้จากหน้าสมาชิกได้
  const staff = ((data ?? []) as { role_code: string }[]).some(
    (r) => r.role_code !== 'customer' && r.role_code !== 'reseller',
  );
  if (staff && !actor.roles.includes('super_admin'))
    throw new AppError(
      403,
      'staff_account',
      'บัญชีนี้เป็นพนักงาน — เฉพาะ Super Admin แก้ไขได้',
    );
}

/** หลังบ้าน: แก้ข้อมูล เปลี่ยนรหัสผ่าน ระงับ/ปลดระงับบัญชีสมาชิก */
export const memberService = {
  async update(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const data = memberUpdate.parse(input);
    const email = data.email.toLowerCase();
    const current = unwrap(
      await db().from('profiles').select('email').eq('id', id).single(),
      'สมาชิก',
    ) as { email: string | null };
    if (current.email !== email)
      await authUpdate(id, { email, email_confirm: true });
    await authUpdate(id, {
      user_metadata: { display_name: data.display_name },
    });
    return unwrap(
      await db()
        .from('profiles')
        .update({
          display_name: data.display_name,
          email,
          phone: data.phone ?? null,
        })
        .eq('id', id)
        .select('id, display_name, email, phone')
        .single(),
      'สมาชิก',
    );
  },

  async setPassword(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const { password } = memberPassword.parse(input);
    await authUpdate(id, { password });
    return { ok: true };
  },

  async ban(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const { reason } = memberBan.parse(input);
    await authUpdate(id, { ban_duration: BAN_FOREVER });
    return unwrap(
      await db()
        .from('profiles')
        .update({ banned_at: new Date().toISOString(), ban_reason: reason })
        .eq('id', id)
        .select('id, banned_at, ban_reason')
        .single(),
      'สมาชิก',
    );
  },

  async unban(actor: Actor | null, id: string) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    await authUpdate(id, { ban_duration: 'none' });
    return unwrap(
      await db()
        .from('profiles')
        .update({ banned_at: null, ban_reason: null })
        .eq('id', id)
        .select('id, banned_at')
        .single(),
      'สมาชิก',
    );
  },

  /**
   * ตั้ง/ยกเลิกตัวแทน (role reseller) → ใช้ราคาตัวแทน + โควตาของแอปพรีเมียม (migration 20261223000100_premium_phase3.sql)
   * เรียกจาก: POST /admin/customers/:id/reseller { reseller } (admin.controller.ts) · หน้าสมาชิกหลังบ้าน
   */
  async setReseller(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const { reseller } = z.object({ reseller: z.boolean() }).parse(input);
    if (reseller)
      unwrap(
        await db()
          .from('user_roles')
          .upsert({ user_id: id, role_code: 'reseller', granted_by: a.userId })
          .select('user_id'),
      );
    else await db().from('user_roles').delete().eq('user_id', id).eq('role_code', 'reseller');
    return { reseller };
  },
};
