import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import {
  newPasswordRule,
  profileAdminUpdate,
} from '../../shared/validators/profile';

import {
  diffProfile,
  listProfileHistory,
  logProfileChanges,
  logProfileEvent,
} from './profile-history';
import {
  assertClosable,
  eraseAccount,
  isDeletedEmail,
  removeAvatar,
  usernameConflict,
  usernameTaken,
} from './user.service';

export const memberPassword = z.object({ password: newPasswordRule });

export const memberBan = z.object({
  reason: z.string().trim().min(3, 'กรุณาระบุเหตุผล').max(300),
});

/** ตำแหน่งที่ตั้งได้จากหน้าสมาชิก (super_admin ตั้งจากหน้าเว็บไม่ได้) · ชื่อไทยใช้ในประวัติบัญชี */
const MEMBER_ROLE = {
  customer: 'ลูกค้า',
  reseller: 'ตัวแทน',
  secretary: 'เลขา',
  admin: 'แอดมิน',
} as const;
export const memberRole = z.object({
  role: z.enum(['customer', 'reseller', 'secretary', 'admin']),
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
  /**
   * PATCH /admin/customers/:id — แอดมินแก้ได้ทุกช่อง รวมชื่อผู้ใช้และอีเมล + บันทึกประวัติ (source admin)
   * อีเมล: อัปเดต profiles ก่อน แล้วค่อยเปลี่ยนใน auth → trigger sync อีเมล (migration 20261230000000) เห็นค่าตรงกันจึงไม่บันทึกซ้ำ
   */
  async update(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const data = profileAdminUpdate.parse(input);
    if (data.email) data.email = data.email.toLowerCase();
    if (data.avatar_path && !data.avatar_path.startsWith(`${id}/`))
      throw errors.forbidden();
    const keys = Object.keys(data);
    if (!keys.length) return { id };
    const before = unwrap(
      await db()
        .from('profiles')
        .select(keys.join(', '))
        .eq('id', id)
        .single(),
      'สมาชิก',
    ) as unknown as Record<string, unknown>;
    if (data.username && (await usernameTaken(data.username, id)))
      throw errors.conflict('username_taken', 'ชื่อผู้ใช้นี้มีคนใช้แล้ว');

    const { data: saved, error } = await db()
      .from('profiles')
      .update(data)
      .eq('id', id)
      .select(
        'id, username, display_name, first_name, last_name, email, phone, birth_date, gender, line_id, facebook_url, avatar_path',
      )
      .single();
    if (error) {
      if (usernameConflict(error))
        throw errors.conflict('username_taken', 'ชื่อผู้ใช้นี้มีคนใช้แล้ว');
      throw error;
    }
    try {
      if (data.email && data.email !== before.email)
        await authUpdate(id, { email: data.email, email_confirm: true });
      if (data.display_name && data.display_name !== before.display_name)
        await authUpdate(id, {
          user_metadata: { display_name: data.display_name },
        });
    } catch (e) {
      // เปลี่ยนใน auth ไม่สำเร็จ (เช่น อีเมลซ้ำ) → คืนค่าเดิมใน profiles
      await db().from('profiles').update(before).eq('id', id);
      throw e;
    }
    if ('avatar_path' in data && before.avatar_path !== data.avatar_path)
      await removeAvatar(before.avatar_path as string | null);
    await logProfileChanges(id, a.userId, 'admin', diffProfile(before, data));
    return saved;
  },

  /** DELETE /admin/customers/:id/avatar — ลบรูปโปรไฟล์ที่ไม่เหมาะสม */
  async removeAvatar(actor: Actor | null, id: string) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const before = unwrap(
      await db().from('profiles').select('avatar_path').eq('id', id).single(),
      'สมาชิก',
    ) as { avatar_path: string | null };
    if (!before.avatar_path) return { ok: true };
    await db().from('profiles').update({ avatar_path: null }).eq('id', id);
    await removeAvatar(before.avatar_path);
    await logProfileChanges(id, a.userId, 'admin', [
      { field: 'avatar_path', old_value: before.avatar_path, new_value: null },
    ]);
    return { ok: true };
  },

  /** GET /admin/customers/:id/history — ใครแก้อะไรในบัญชีนี้ */
  async history(actor: Actor | null, id: string) {
    requirePermission(actor, 'customers.read');
    return listProfileHistory(id, 50);
  },

  async setPassword(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const { password } = memberPassword.parse(input);
    await authUpdate(id, { password });
    await logProfileEvent(id, a.userId, 'admin', 'password', 'ตั้งรหัสใหม่');
    return { ok: true };
  },

  async ban(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const { reason } = memberBan.parse(input);
    await authUpdate(id, { ban_duration: BAN_FOREVER });
    await logProfileEvent(id, a.userId, 'admin', 'banned', `ระงับ: ${reason}`);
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
    await logProfileEvent(id, a.userId, 'admin', 'banned', 'ปลดระงับ');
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
   * PUT /admin/customers/:id/role { role } — ตั้งตำแหน่งเดียวให้สมาชิก (แทนตำแหน่งเดิม)
   * ลูกค้า/ตัวแทน = สิทธิ์ customers.manage · เลขา/แอดมิน = ต้องมี staff.manage (Super Admin) เหมือนหน้า /admin/staff
   * ถอนของเก่าก่อนแล้วค่อยให้ของใหม่ → ถ้าล้มกลางทาง จะเหลือสิทธิ์น้อยกว่า ไม่ใช่มากกว่า
   */
  async setRole(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const { role } = memberRole.parse(input);
    if (role === 'admin' || role === 'secretary')
      requirePermission(actor, 'staff.manage');
    const target = unwrap(
      await db()
        .from('profiles')
        .select('email, user_roles!user_roles_user_id_fkey(role_code)')
        .eq('id', id)
        .single(),
      'สมาชิก',
    ) as unknown as {
      email: string | null;
      user_roles: { role_code: string }[];
    };
    if (isDeletedEmail(target.email))
      throw errors.unprocessable('account_deleted', 'บัญชีนี้ถูกลบแล้ว');
    const now = target.user_roles.map((r) => r.role_code);
    if (now.includes('super_admin'))
      throw errors.unprocessable('staff_account', 'เปลี่ยนตำแหน่ง Super Admin จากหน้านี้ไม่ได้');

    const remove = now.filter((r) => r !== 'customer' && r !== role);
    if (remove.length) {
      const { error } = await db()
        .from('user_roles')
        .delete()
        .eq('user_id', id)
        .in('role_code', remove);
      if (error) throw error;
    }
    if (!now.includes(role))
      unwrap(
        await db()
          .from('user_roles')
          .upsert({ user_id: id, role_code: role, granted_by: a.userId })
          .select('user_id'),
      );
    if (remove.length || !now.includes(role))
      await logProfileEvent(id, a.userId, 'admin', 'role', MEMBER_ROLE[role]);
    return { role };
  },

  /**
   * DELETE /admin/customers/:id — แอดมินลบสมาชิก (ใช้ขั้นตอนเดียวกับลูกค้าลบเอง: user.service.ts eraseAccount)
   * ลบข้อมูลส่วนตัว + เข้าสู่ระบบไม่ได้ถาวร แต่คำสั่งซื้อ/ประวัติเงินยังอยู่ · บัญชีผู้ดูแลต้องถอนตำแหน่งก่อน
   */
  async remove(actor: Actor | null, id: string) {
    const a = requirePermission(actor, 'customers.manage');
    await assertCustomerOnly(a, id);
    const profile = unwrap(
      await db()
        .from('profiles')
        .select('email, user_roles!user_roles_user_id_fkey(role_code)')
        .eq('id', id)
        .single(),
      'สมาชิก',
    ) as unknown as {
      email: string | null;
      user_roles: { role_code: string }[];
    };
    if (isDeletedEmail(profile.email))
      throw errors.unprocessable('account_deleted', 'บัญชีนี้ถูกลบแล้ว');
    if (profile.user_roles.some((r) => r.role_code !== 'customer' && r.role_code !== 'reseller'))
      throw errors.unprocessable('staff_account', 'บัญชีนี้เป็นผู้ดูแล เปลี่ยนตำแหน่งเป็นลูกค้าก่อนลบ');
    const avatarPath = await assertClosable(id, true);
    await eraseAccount(id, avatarPath, {
      actorId: a.userId,
      source: 'admin',
      reason: 'แอดมินลบบัญชี',
    });
    return { ok: true };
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
