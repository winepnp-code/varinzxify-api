import { isLocalSupabase } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';
import type { Permission, RoleCode } from '../../shared/validators/access';
import { errors } from '../http/http';

export type { Permission, RoleCode };

/** ผู้เรียกใช้งานที่ยืนยันตัวตนแล้ว — ทุก service รับค่านี้แทนการเชื่อข้อมูลจากหน้าเว็บ */
export interface Actor {
  userId: string;
  email: string | null;
  roles: RoleCode[];
  permissions: ReadonlySet<Permission>;
  /** super admin ที่ยังไม่ยืนยัน 2FA ในเซสชันนี้: สิทธิ์หลังบ้านถูกระงับจนกว่าจะยืนยัน (บทบาทอื่นไม่ต้องใช้ 2FA) */
  mfaRequired: boolean;
  aal?: 'aal1' | 'aal2' | null;
  invited?: boolean;
}

/**
 * ค่าเริ่มต้นบังคับ 2FA สำหรับ super admin (ใช้ใน loadActor ด้านล่าง)
 * ปิดได้ด้วย STAFF_REQUIRE_MFA=false เฉพาะตอนพัฒนา หรือเมื่อใช้ Supabase จำลอง (e2e production build: playwright.flow.config.ts)
 * เพราะตัวจำลอง (database/local/gotrue.ts) ไม่รองรับ 2FA · Supabase จริงบน production บังคับเสมอ
 */
export const staffMfa = () =>
  process.env.STAFF_REQUIRE_MFA !== 'false' ||
  (process.env.NODE_ENV === 'production' && !isLocalSupabase());

export async function loadActor(
  userId: string,
  email: string | null,
  aal: 'aal1' | 'aal2' | null = null,
): Promise<Actor> {
  const [{ data, error }, profile] = await Promise.all([
    db()
      .from('user_roles')
      .select('role_code, roles(role_permissions(permission_code))')
      .eq('user_id', userId),
    db().from('profiles').select('banned_at').eq('id', userId).maybeSingle(),
  ]);
  if (error) throw error;
  // บัญชีที่ถูกระงับใช้งานอะไรไม่ได้เลย (หน้าเว็บแสดงหน้า "บัญชีถูกระงับ")
  if ((profile.data as { banned_at: string | null } | null)?.banned_at)
    throw errors.banned();
  const rows = (data ?? []) as unknown as {
    role_code: RoleCode;
    roles: { role_permissions: { permission_code: Permission }[] } | null;
  }[];
  const isSuperAdmin = rows.some(({ role_code }) => role_code === 'super_admin');
  // บังคับยืนยัน 2FA เฉพาะ super admin · admin / เลขา / สมาชิก ใช้รหัสผ่านอย่างเดียว
  const mfaRequired = isSuperAdmin && staffMfa() && aal !== 'aal2';
  const permissions = new Set<Permission>();
  for (const r of rows) {
    if (
      mfaRequired ||
      (r.role_code !== 'super_admin' &&
        r.role_code !== 'admin' &&
        r.role_code !== 'secretary')
    )
      continue;
    for (const p of r.roles?.role_permissions ?? []) {
      if (p.permission_code === 'staff.manage' && r.role_code !== 'super_admin')
        continue;
      permissions.add(p.permission_code);
    }
  }
  if (isSuperAdmin && !mfaRequired) {
    const { data: catalog, error: catalogError } = await db()
      .from('permissions')
      .select('code');
    if (catalogError) throw catalogError;
    for (const row of catalog ?? []) permissions.add(row.code as Permission);
  }
  return {
    userId,
    email,
    roles: rows.map((r) => r.role_code),
    permissions,
    mfaRequired,
    aal,
  };
}

/** อ่าน claim aal จาก access token ที่ Supabase ยืนยันแล้ว */
function aalOf(token: string): 'aal1' | 'aal2' | null {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { aal?: string };
    return payload.aal === 'aal2'
      ? 'aal2'
      : payload.aal === 'aal1'
        ? 'aal1'
        : null;
  } catch {
    return null;
  }
}

/** ยืนยัน JWT ของ Supabase จาก header Authorization: Bearer <access_token> */
export async function actorFromRequest(
  request: Request,
): Promise<Actor | null> {
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Bearer ') || header.startsWith('Bearer sk_'))
    return null;
  const token = header.slice(7);
  const { data, error } = await db().auth.getUser(token);
  if (error || !data.user) return null;
  const actor = await loadActor(data.user.id, data.user.email ?? null, aalOf(token));
  if (data.user.invited_at && data.user.email_confirmed_at) actor.invited = true;
  return actor;
}

export function requireActor(actor: Actor | null): Actor {
  if (!actor) throw errors.unauthorized();
  return actor;
}

/** ตรวจสิทธิ์ที่ backend ทุกครั้ง — ไม่พึ่งการซ่อนเมนูหน้าเว็บ */
export function requirePermission(
  actor: Actor | null,
  permission: Permission,
): Actor {
  const a = requireActor(actor);
  if (!a.permissions.has(permission)) throw errors.forbidden();
  return a;
}
