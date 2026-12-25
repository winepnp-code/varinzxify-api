import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import {
  AppError,
  errors,
  pageMeta,
  paginationSchema,
  rangeOf,
  unwrap,
} from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { securityLog } from '../../common/logger/security-log';
import { createAdminClient } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';
import {
  accountDelete,
  passwordChange,
  profileSelfUpdate,
  usernameRule,
  usernameSet,
} from '../../shared/validators/profile';

import { assertLoginAllowed, recordLoginFailure } from './login-guard';
import { verifyUsernameLogin } from './login-turnstile';
import {
  diffProfile,
  listProfileHistory,
  logProfileChanges,
  logProfileEvent,
} from './profile-history';
import { assertUploadedFile } from '../../shared/security/upload-check';

/** ช่องข้อมูลบัญชีที่หน้าเว็บอ่านได้ (ของตัวเองเท่านั้น) */
export const PROFILE_COLUMNS =
  'id, customer_code, username, display_name, first_name, last_name, email, phone, birth_date, gender, line_id, facebook_url, avatar_path, stars, balance_satang, referral_code, marketing_consent, created_at, updated_at';

/** ข้อมูลบัญชีที่ GET /me/profile คืน (หน้าเว็บใช้ชนิดนี้ผ่าน api-types) */
export interface ProfileView {
  id: string;
  customer_code: string;
  username: string | null;
  display_name: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  birth_date: string | null;
  gender: 'male' | 'female' | 'other' | 'unspecified' | null;
  line_id: string | null;
  facebook_url: string | null;
  avatar_path: string | null;
  stars: number;
  balance_satang: number;
  referral_code: string;
  marketing_consent: boolean;
  created_at: string;
  updated_at: string;
  /** false = สมัครด้วย Google อย่างเดียว (ไม่มีรหัสผ่านให้เปลี่ยน) */
  has_password: boolean;
}

/** รูปโปรไฟล์ → bucket avatars (migration 20261230000000_profile_v2.sql) */
const AVATAR_MIME = ['image/webp', 'image/png', 'image/jpeg'] as const;
const AVATAR_EXT: Record<string, string> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};

/** ลบรูปโปรไฟล์เก่า (ไม่สำเร็จไม่เป็นไร แค่บันทึก log) */
export async function removeAvatar(path: string | null | undefined) {
  if (!path) return;
  const { error } = await db().storage.from('avatars').remove([path]);
  if (error) logger.warn('avatar.remove_failed', { path, err: error });
}

/** ชื่อผู้ใช้นี้มีคนใช้แล้วหรือยัง (ไม่สนตัวพิมพ์) — ยกเว้นบัญชี exceptId */
export async function usernameTaken(username: string, exceptId?: string) {
  let q = db().from('profiles').select('id').eq('username', username);
  if (exceptId) q = q.neq('id', exceptId);
  const { data, error } = await q.limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

/**
 * เสนอชื่อผู้ใช้ที่ว่าง 3 ชื่อ จากชื่อที่มีคนใช้แล้ว (เช่น wine → wine_th, wine24, wine_shop)
 * ทุกชื่อผ่านกติกา usernameRule และเช็กกับฐานข้อมูลในครั้งเดียว
 */
async function suggestUsernames(base: string): Promise<string[]> {
  const stem = base.replace(/_+$/, '').slice(0, 14);
  const rand = (n: number) =>
    String(Math.floor(Math.random() * 10 ** n)).padStart(n, '0');
  const year = String(new Date().getFullYear()).slice(2);
  const candidates = [
    ...new Set(
      [
        `${stem}_th`,
        `${stem}${rand(2)}`,
        `${stem}_${rand(3)}`,
        `${stem}${year}`,
        `${stem}_shop`,
        `${stem}_${rand(4)}`,
        `${stem}x${rand(2)}`,
      ].filter((c) => usernameRule.safeParse(c).success),
    ),
  ];
  if (!candidates.length) return [];
  const { data, error } = await db()
    .from('profiles')
    .select('username')
    .in('username', candidates);
  if (error) throw error;
  const used = new Set(
    (data ?? []).map((r) => (r as { username: string }).username),
  );
  return candidates.filter((c) => !used.has(c)).slice(0, 3);
}

/** unique index ชนกันตอนบันทึกพร้อมกัน → ตอบ 409 แทน 500 */
export function usernameConflict(error: { code?: string; message?: string }) {
  return (
    error.code === '23505' || /profiles_username_key/.test(error.message ?? '')
  );
}

const USERNAME_TAKEN = () =>
  errors.conflict('username_taken', 'ชื่อผู้ใช้นี้มีคนใช้แล้ว');
const USERNAME_LOCKED = () =>
  errors.conflict('username_locked', 'ตั้งชื่อผู้ใช้ไปแล้ว เปลี่ยนเองไม่ได้ — ติดต่อแอดมิน');

const PAID = ['paid', 'processing', 'delivered'];

/** ยอดซื้อที่ชำระแล้วต่อคน (เฉพาะคนในหน้านั้น) */
export async function spentByUser(ids: string[]) {
  const out = new Map<string, { total: number; count: number }>();
  if (!ids.length) return out;
  const { data, error } = await db()
    .from('orders')
    .select('user_id, amount_satang')
    .in('user_id', ids)
    .in('status', PAID);
  if (error) throw error;
  for (const o of (data ?? []) as {
    user_id: string;
    amount_satang: number;
  }[]) {
    const cur = out.get(o.user_id) ?? { total: 0, count: 0 };
    cur.total += Number(o.amount_satang);
    cur.count += 1;
    out.set(o.user_id, cur);
  }
  return out;
}

/** อีเมลปิดตายของบัญชีที่ลบแล้ว (ใช้ซ่อนออกจากรายชื่อสมาชิกด้วย) */
const DELETED_DOMAIN = '@deleted.invalid';
export const isDeletedEmail = (email: string | null | undefined) =>
  Boolean(email?.endsWith(DELETED_DOMAIN));

/**
 * ตรวจว่าลบบัญชีนี้ได้ไหม: ต้องไม่มีเงินในกระเป๋า และไม่มีคำสั่งซื้อค้าง → คืน path รูปโปรไฟล์ไว้ลบต่อ
 * เรียกจาก: deleteMe (ลูกค้าลบเอง) · member.service.ts remove (แอดมินลบ)
 */
export async function assertClosable(id: string, byAdmin = false) {
  const profile = unwrap(
    await db()
      .from('profiles')
      .select('balance_satang, avatar_path')
      .eq('id', id)
      .single(),
    'สมาชิก',
  ) as { balance_satang: number; avatar_path: string | null };
  if (Number(profile.balance_satang) > 0)
    throw errors.unprocessable(
      'balance_remaining',
      byAdmin
        ? 'สมาชิกยังมีเงินคงเหลือในกระเป๋า ปรับยอดเงินเป็น 0 ก่อนลบ'
        : 'ยังมีเงินคงเหลือในกระเป๋า กรุณาใช้ให้หมดหรือติดต่อร้านก่อนลบบัญชี',
    );
  const { count, error } = await db()
    .from('orders')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', id)
    .in('status', ['pending', 'paid', 'processing']);
  if (error) throw error;
  if (count)
    throw errors.unprocessable(
      'orders_open',
      byAdmin
        ? 'สมาชิกมีคำสั่งซื้อที่ยังไม่เสร็จ จัดการให้เสร็จก่อนลบ'
        : 'มีคำสั่งซื้อที่ยังดำเนินการไม่เสร็จ กรุณารอให้เสร็จก่อนลบบัญชี',
    );
  return profile.avatar_path;
}

/** ลบข้อมูลส่วนตัว + ปิดการเข้าสู่ระบบถาวร (คำสั่งซื้อ/บัญชีการเงินยังอยู่) · ต้องผ่าน assertClosable ก่อน */
export async function eraseAccount(
  id: string,
  avatarPath: string | null,
  by: { actorId: string; source: 'self' | 'admin'; reason: string },
) {
  // 1) ปิดการเข้าสู่ระบบ + เปลี่ยนอีเมลเป็นที่อยู่ปิดตาย (อีเมลเดิมสมัครใหม่ได้)
  const deletedEmail = `deleted-${id}${DELETED_DOMAIN}`;
  const { error: authErr } = await db().auth.admin.updateUserById(id, {
    email: deletedEmail,
    email_confirm: true,
    password: `${randomUUID()}${randomUUID()}`,
    user_metadata: {},
    ban_duration: '876000h',
  });
  if (authErr) throw authErr;

  // 2) ล้างข้อมูลส่วนตัวในโปรไฟล์ (คำสั่งซื้อ/ยอดเงินเก็บไว้ตามบัญชีร้าน)
  unwrap(
    await db()
      .from('profiles')
      .update({
        username: null,
        display_name: 'บัญชีที่ลบแล้ว',
        first_name: null,
        last_name: null,
        email: deletedEmail,
        phone: null,
        birth_date: null,
        gender: null,
        line_id: null,
        facebook_url: null,
        avatar_path: null,
        marketing_consent: false,
        banned_at: new Date().toISOString(),
        ban_reason: by.reason,
      })
      .eq('id', id)
      .select('id')
      .single(),
  );
  await removeAvatar(avatarPath);

  // 3) ลบข้อมูลที่เก็บค่าส่วนตัวเดิมไว้: ประวัติแก้ไข (มีอีเมล/เบอร์เก่า) · ข้อมูลภาษีที่บันทึก · ของที่ชอบ
  for (const table of ['profile_history', 'tax_profiles', 'favorites']) {
    const { error } = await db().from(table).delete().eq('user_id', id);
    if (error) logger.warn('account_delete.cleanup_failed', { table, err: error });
  }
  await logProfileEvent(
    id,
    by.actorId,
    by.source,
    'deleted',
    by.source === 'admin' ? 'ลบบัญชีโดยแอดมิน' : 'ลบบัญชีโดยเจ้าของบัญชี',
  );
  logger.info('account.deleted', { userId: id, actorId: by.actorId });
}

export const userService = {
  /** GET /me/profile — ข้อมูลบัญชีของตัวเอง + has_password (บัญชี Google ล้วนไม่มีรหัสผ่าน) */
  async me(actor: Actor | null): Promise<ProfileView> {
    const a = requireActor(actor);
    const profile = unwrap(
      await db()
        .from('profiles')
        .select(PROFILE_COLUMNS)
        .eq('id', a.userId)
        .single(),
    ) as unknown as Omit<ProfileView, 'has_password'>;
    const { data } = await db().auth.admin.getUserById(a.userId);
    const providers = (data.user?.app_metadata?.providers ?? []) as string[];
    return { ...profile, has_password: providers.includes('email') };
  },

  /** PATCH /me/profile — ลูกค้าแก้ข้อมูลเอง (ยกเว้นชื่อผู้ใช้/อีเมล) + บันทึกประวัติ */
  async updateMe(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const data = profileSelfUpdate.parse(input);
    if (data.avatar_path && !data.avatar_path.startsWith(`${a.userId}/`))
      throw errors.forbidden();
    // ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (shared/security/upload-check.ts)
    if (data.avatar_path)
      await assertUploadedFile('avatars', data.avatar_path, { userId: a.userId });
    const keys = Object.keys(data);
    if (!keys.length) return { id: a.userId };
    const before = unwrap(
      await db()
        .from('profiles')
        .select(keys.join(', '))
        .eq('id', a.userId)
        .single(),
    ) as unknown as Record<string, unknown>;
    const saved = unwrap(
      await db()
        .from('profiles')
        .update(data)
        .eq('id', a.userId)
        .select('id')
        .single(),
    );
    // ชื่อที่แสดงเก็บใน auth ด้วย (ตรงกับตอนสมัคร)
    if (data.display_name && data.display_name !== before.display_name)
      await db().auth.admin.updateUserById(a.userId, {
        user_metadata: { display_name: data.display_name },
      });
    if ('avatar_path' in data && before.avatar_path !== data.avatar_path)
      await removeAvatar(before.avatar_path as string | null);
    await logProfileChanges(
      a.userId,
      a.userId,
      'self',
      diffProfile(before, data),
    );
    return saved;
  },

  /** POST /me/username — ตั้งชื่อผู้ใช้ได้ครั้งเดียว (มีแล้ว = 409 username_locked) */
  async setUsername(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const { username } = usernameSet.parse(input);
    const current = unwrap(
      await db()
        .from('profiles')
        .select('username')
        .eq('id', a.userId)
        .single(),
    ) as { username: string | null };
    if (current.username) throw USERNAME_LOCKED();
    if (await usernameTaken(username)) throw USERNAME_TAKEN();
    // .is('username', null) กันกดพร้อมกัน 2 ครั้ง
    const { data, error } = await db()
      .from('profiles')
      .update({ username })
      .eq('id', a.userId)
      .is('username', null)
      .select('username');
    if (error) {
      if (usernameConflict(error)) throw USERNAME_TAKEN();
      throw error;
    }
    if (!data?.length) throw USERNAME_LOCKED();
    await logProfileEvent(a.userId, a.userId, 'self', 'username', username);
    return { username };
  },

  /** GET /users/username-available — ใช้ตอนสมัคร (สาธารณะ จำกัดความถี่ต่อ IP) */
  async usernameAvailable(params: Record<string, unknown>, ip: string) {
    const limit = await rateLimit('api', `username:${ip}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const parsed = usernameRule.safeParse(params.username ?? '');
    if (!parsed.success)
      return {
        available: false,
        reason: parsed.error.issues[0]?.message ?? 'ไม่ถูกต้อง',
      };
    const taken = await usernameTaken(parsed.data);
    return {
      available: !taken,
      reason: taken ? 'ชื่อผู้ใช้นี้มีคนใช้แล้ว' : null,
      // ชื่อซ้ำ → เสนอชื่อใกล้เคียงที่ว่างจริง 3 ชื่อ (หน้าสมัครกดเลือกได้)
      suggestions: taken ? await suggestUsernames(parsed.data) : [],
    };
  },

  /**
   * POST /auth/login (และ /auth/login-username เดิม) — เข้าสู่ระบบด้วยอีเมลหรือชื่อผู้ใช้
   * หน้าเว็บ login-form.tsx → server action loginWithPassword → ที่นี่ (เบราว์เซอร์ไม่ยิงรหัสผ่านตรงไป Supabase แล้ว)
   * - ชื่อผู้ใช้: หาอีเมลฝั่ง API เท่านั้น (ไม่ส่งอีเมลกลับไป กันคนเดาอีเมลจากชื่อ)
   * - ตรวจรหัสด้วย client แยกตัว (แบบ changePassword) แล้วคืน token ให้ server action ตั้ง session ผ่าน Supabase SSR
   * - ผิดทุกกรณีตอบข้อความเดียวกัน (ไม่บอกว่ามีบัญชีนี้ไหม)
   * - ด่านรหัสผิด: login-guard.ts (นับเฉพาะครั้งที่ผิด 5/บัญชี 20/IP ต่อ 15 นาที · ระหว่างล็อกตอบ 429 แม้รหัสถูก)
   */
  async login(input: unknown, ip: string) {
    // กันยิงรัวทั่วไปต่อ IP (นับทุกครั้ง) — ด่านรหัสผิดจริงอยู่ใน login-guard.ts
    const ipLimit = await rateLimit('api', `login-ip:${ip}`);
    if (!ipLimit.ok) {
      securityLog('rate_limited', { ip, path: '/auth/login' });
      throw errors.tooMany(ipLimit.retryAfterSeconds);
    }
    const body = z
      .object({
        identifier: z.string().trim().toLowerCase().min(1).max(254).optional(),
        username: z.string().trim().toLowerCase().min(1).max(40).optional(),
        password: z.string().min(1).max(72),
        captchaToken: z.string().trim().max(2048).optional(),
      })
      .parse(input);
    const identifier = body.identifier ?? body.username;
    if (!identifier) throw errors.badRequest('กรุณากรอกอีเมลหรือชื่อผู้ใช้');
    await verifyUsernameLogin(body.captchaToken);
    const byEmail = identifier.includes('@');
    const invalid = () =>
      new AppError(
        401,
        'invalid_login',
        byEmail
          ? 'อีเมลหรือรหัสผ่านไม่ถูกต้อง'
          : 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง',
      );

    // หาอีเมลของบัญชี (ชื่อผู้ใช้ → อีเมลในโปรไฟล์)
    let email: string | null = byEmail ? identifier : null;
    if (!byEmail) {
      const { data: profile, error } = await db()
        .from('profiles')
        .select('email')
        .eq('username', identifier)
        .maybeSingle();
      if (error) throw error;
      email =
        (profile as { email: string | null } | null)?.email?.toLowerCase() ??
        null;
    }
    // key ของด่าน: อีเมล (ชื่อผู้ใช้ที่ไม่มีจริงก็ล็อกเหมือนกัน ไม่บอกว่ามีไหม)
    const account = email ?? `name:${identifier}`;
    await assertLoginAllowed(account, ip);
    if (!email) {
      await recordLoginFailure(account, ip);
      throw invalid();
    }

    const res = await createAdminClient().auth.signInWithPassword({
      email,
      password: body.password,
    });
    if (res.error || !res.data.session) {
      const msg = res.error?.message ?? '';
      // 2 กรณีนี้ Supabase ตอบหลังตรวจรหัสถูกแล้ว จึงไม่นับเป็นรหัสผิด
      if (/email not confirmed/i.test(msg))
        throw new AppError(
          403,
          'email_not_confirmed',
          'กรุณายืนยันอีเมลก่อนเข้าสู่ระบบ',
        );
      if (/banned/i.test(msg))
        throw new AppError(403, 'banned', 'บัญชีนี้ถูกระงับการใช้งาน กรุณาติดต่อร้าน');
      await recordLoginFailure(account, ip);
      throw invalid();
    }
    securityLog('login_success', {
      ip,
      account,
      userId: res.data.session.user?.id ?? null,
    });
    return {
      access_token: res.data.session.access_token,
      refresh_token: res.data.session.refresh_token,
    };
  },

  /** ชื่อเดิม (endpoint /auth/login-username และ spec เก่า) — ใช้ด่านเดียวกับ login */
  loginWithUsername(input: unknown, ip: string) {
    return userService.login(input, ip);
  },

  /** POST /me/avatar/upload — ออก signed upload URL ไปโฟลเดอร์ของตัวเองใน bucket avatars */
  async createAvatarUpload(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const { content_type } = z
      .object({
        content_type: z.enum(AVATAR_MIME, 'รองรับเฉพาะไฟล์ WEBP, PNG, JPG'),
      })
      .parse(input);
    const limit = await rateLimit('slip', `avatar:${a.userId}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const path = `${a.userId}/${randomUUID()}.${AVATAR_EXT[content_type]}`;
    const res = await db().storage.from('avatars').createSignedUploadUrl(path);
    if (res.error) throw res.error;
    return { path, token: res.data.token, signed_url: res.data.signedUrl };
  },

  /**
   * POST /me/password — ลูกค้าเปลี่ยนรหัสผ่านเอง ต้องใส่รหัสเดิมให้ถูก
   * ตรวจรหัสเดิมด้วย client ตัวใหม่ที่ทิ้งหลังใช้ (ห้ามใช้ db() ตัวกลาง เพราะ session จะติดไปกับทุก query)
   */
  async changePassword(
    actor: Actor | null,
    input: unknown,
    currentToken: string | null = null,
  ) {
    const a = requireActor(actor);
    const limit = await rateLimit('auth', `password:${a.userId}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = passwordChange.parse(input);
    if (!a.email) throw errors.unprocessable('no_email', 'บัญชีนี้ไม่มีอีเมล');
    const check = await createAdminClient().auth.signInWithPassword({
      email: a.email,
      password: data.current_password,
    });
    if (check.error || !check.data.user)
      throw new AppError(401, 'wrong_password', 'รหัสผ่านเดิมไม่ถูกต้อง');
    const { error } = await db().auth.admin.updateUserById(a.userId, {
      password: data.new_password,
    });
    if (error) {
      if (/password/i.test(error.message))
        throw errors.unprocessable('weak_password', 'รหัสผ่านไม่ปลอดภัยพอ');
      throw error;
    }
    // ตั้งรหัสใหม่แล้ว session เก่าบนเครื่องอื่นต้องใช้ไม่ได้ (ตรวจความปลอดภัยข้อ 17)
    // สั่งชัดเจนไม่พึ่งพฤติกรรมของ Supabase · ทำไม่สำเร็จ = แจ้ง log (รหัสเปลี่ยนแล้ว ไม่ย้อนกลับ)
    if (currentToken) {
      const { error: outErr } = await db().auth.admin.signOut(currentToken, 'others');
      if (outErr) logger.warn('password.signout_others_failed', { userId: a.userId });
    }
    await logProfileEvent(a.userId, a.userId, 'self', 'password', 'เปลี่ยนแล้ว');
    return { ok: true };
  },

  /**
   * POST /me/delete — ลูกค้าลบบัญชีของตัวเอง (หน้าเว็บ account-delete.tsx → server action deleteAccount)
   * ลบแถวจริงไม่ได้ เพราะคำสั่งซื้อ/บัญชีการเงินอ้างถึงบัญชีนี้และต้องเก็บไว้ตามกฎหมาย
   * จึง "ลบข้อมูลส่วนตัว" แทน: เปลี่ยนอีเมลเป็นที่อยู่ปิดตาย · ล้างชื่อ/เบอร์/รูป/ข้อมูลภาษี · ระงับการเข้าสู่ระบบถาวร
   * ข้อห้าม: พนักงานลบเองไม่ได้ · มีเงินในกระเป๋า หรือคำสั่งซื้อที่ยังไม่เสร็จ = ให้จัดการก่อน
   */
  async deleteMe(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const limit = await rateLimit('auth', `delete:${a.userId}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = accountDelete.parse(input);
    if (a.roles.some((r) => r !== 'customer' && r !== 'reseller'))
      throw errors.unprocessable(
        'staff_account',
        'บัญชีพนักงานลบเองไม่ได้ ให้ Super Admin ถอนสิทธิ์ก่อน',
      );

    const avatarPath = await assertClosable(a.userId);

    // บัญชีที่มีรหัสผ่าน → ต้องใส่รหัสให้ถูก (ตรวจด้วย client แยกตัวแบบ changePassword)
    const { data: authUser } = await db().auth.admin.getUserById(a.userId);
    const providers = (authUser.user?.app_metadata?.providers ?? []) as string[];
    if (providers.includes('email')) {
      const check =
        a.email && data.password
          ? await createAdminClient().auth.signInWithPassword({
              email: a.email,
              password: data.password,
            })
          : null;
      if (!check || check.error || !check.data.user)
        throw new AppError(401, 'wrong_password', 'รหัสผ่านไม่ถูกต้อง');
    }

    await eraseAccount(a.userId, avatarPath, {
      actorId: a.userId,
      source: 'self',
      reason: 'ลูกค้าลบบัญชีเอง',
    });
    return { ok: true };
  },

  /** GET /me/profile/history — ประวัติการแก้ไขบัญชีของตัวเอง 20 รายการล่าสุด */
  async myHistory(actor: Actor | null) {
    const a = requireActor(actor);
    return listProfileHistory(a.userId, 20);
  },

  /** สินค้าที่ชอบของผู้ใช้ปัจจุบัน */
  async favorites(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('favorites')
        .select('product:products(slug, name)')
        .eq('user_id', a.userId),
    ) as unknown as { product: { slug: string; name: string } | null }[];
  },

  /** แอดมิน: รายชื่อสมาชิก + ยอดเงินคงเหลือ + ยอดซื้อสะสม (ค้นหาด้วยรหัส ชื่อ อีเมล เบอร์) */
  async search(actor: Actor | null, params: Record<string, unknown>) {
    requirePermission(actor, 'customers.read');
    const page = paginationSchema.parse({ pageSize: 25, ...params });
    const q =
      typeof params.q === 'string'
        ? params.q
            .replace(/[%,()*\\:"']/g, '')
            .replace(/^@/, '') // ค้นด้วย @ชื่อผู้ใช้ ได้
            .slice(0, 60)
        : '';
    let req = db()
      .from('profiles')
      .select(
        'id, customer_code, username, display_name, email, phone, avatar_path, stars, balance_satang, banned_at, created_at, user_roles!user_roles_user_id_fkey(role_code)',
        { count: 'exact' },
      )
      .order('created_at', { ascending: false })
      .range(...rangeOf(page));
    if (q)
      req = req.or(
        `customer_code.ilike.%${q}%,username.ilike.%${q}%,display_name.ilike.%${q}%,email.ilike.%${q}%,phone.ilike.%${q}%`,
      );
    // บัญชีที่ลบแล้ว (eraseAccount) ไม่แสดงในรายชื่อ · ข้อมูลออเดอร์เก่ายังเปิดดูได้จากหน้าคำสั่งซื้อ
    req = req.or(`email.is.null,email.not.like.*${DELETED_DOMAIN}`);
    if (params.status === 'banned') req = req.not('banned_at', 'is', null);
    if (params.status === 'active') req = req.is('banned_at', null);
    const { data, error, count } = await req;
    if (error) throw error;
    const rows = (data ?? []) as unknown as {
      id: string;
      user_roles: { role_code: string }[];
    }[];
    const spent = await spentByUser(rows.map((p) => p.id));
    return {
      items: rows.map(({ user_roles, ...p }) => ({
        ...p,
        roles: user_roles.map((r) => r.role_code), // ตำแหน่ง (คอลัมน์ "ตำแหน่ง" หน้ารายชื่อ)
        total_spent_satang: spent.get(p.id)?.total ?? 0,
        order_count: spent.get(p.id)?.count ?? 0,
      })),
      meta: pageMeta(page, count ?? 0),
    };
  },
};
