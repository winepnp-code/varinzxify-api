import { z } from 'zod';

/**
 * ข้อมูลส่วนตัวลูกค้า — ใช้ทั้งฟอร์มหน้าเว็บ (ตรวจก่อนส่ง) และ API (ตรวจจริง)
 * API: varinzxify-api/src/modules/users/ (user.service.ts / member.service.ts)
 * แก้ไฟล์นี้แล้วคัดลอกไป varinzxify-client/src/lib/validators/profile.ts
 */

/**
 * ชื่อผู้ใช้ (ตั้งตอนสมัคร ลูกค้าเปลี่ยนเองไม่ได้ · ใช้เข้าสู่ระบบแทนอีเมลได้)
 * ต้องตรงกับ username_ok() ใน migration 20261231000100_username_rules.sql
 */

/** คำสงวน — ห้ามใช้ทั้งชื่อตรงตัว */
export const RESERVED_USERNAMES = [
  'admin',
  'administrator',
  'root',
  'support',
  'system',
  'staff',
  'varinz',
  'varinzxify',
  'official',
  'help',
  'owner',
  'moderator',
  'null',
  'undefined',
  'account',
  'login',
  'register',
  'logout',
  'signup',
  'shop',
  'store',
  'api',
  'www',
  'mail',
  'security',
  'billing',
  'payment',
  'wallet',
  'test',
];

/** คำต้องห้ามแบบ "มีปนอยู่ในชื่อ" — กันชื่อปลอมเป็นร้าน/ทีมงาน เช่น varinz_admin, support01 */
export const BANNED_USERNAME_PARTS = [
  'admin',
  'varinz',
  'official',
  'support',
  'staff',
  'moderator',
  'system',
  'root',
];

/** กติกาชื่อผู้ใช้ทีละข้อ — หน้า register และ username setup ใช้กติกาชุดเดียวกัน */
export const USERNAME_RULES: { label: string; ok: (v: string) => boolean }[] = [
  { label: 'ยาว 4–20 ตัว', ok: (v) => v.length >= 4 && v.length <= 20 },
  {
    label: 'ใช้ได้เฉพาะ a-z, 0-9 และ _',
    ok: (v) => /^[a-z0-9_]*$/.test(v) && v.length > 0,
  },
  { label: 'ขึ้นต้นด้วยตัวอักษร a-z', ok: (v) => /^[a-z]/.test(v) },
  {
    label: 'ห้ามขึ้นต้น/ลงท้ายด้วย _ หรือมี __ ติดกัน',
    ok: (v) => v.length > 0 && !/^_|_$|__/.test(v),
  },
  {
    label: 'ไม่ใช่คำสงวน และไม่มีคำต้องห้ามปนอยู่',
    ok: (v) =>
      v.length > 0 &&
      !RESERVED_USERNAMES.includes(v) &&
      !BANNED_USERNAME_PARTS.some((p) => v.includes(p)),
  },
];

/** ชื่อผู้ใช้: ผ่านกติกาทุกข้อใน USERNAME_RULES (ข้อความ error = ข้อแรกที่ไม่ผ่าน) */
export const usernameRule = z
  .string()
  .trim()
  .toLowerCase()
  .superRefine((v, ctx) => {
    const bad = USERNAME_RULES.find((r) => !r.ok(v));
    if (bad) ctx.addIssue({ code: 'custom', message: bad.label });
  });

/** ช่องว่าง "" = ลบค่า (null) */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `ไม่เกิน ${max} ตัวอักษร`)
    .nullish()
    .transform((v) => v || null);

/** วันเกิด YYYY-MM-DD: ไม่ใช่วันในอนาคต และอายุ 5–120 ปี */
const birthDate = z
  .string()
  .nullish()
  .transform((v) => v || null)
  .refine((v) => {
    if (!v) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return false;
    const age = (Date.now() - d.getTime()) / (365.25 * 86_400_000);
    return age >= 5 && age <= 120;
  }, 'วันเกิดไม่ถูกต้อง');

/** ช่องที่ลูกค้าแก้เองได้ (หน้าบัญชีของฉัน → PATCH /me/profile) — ส่งมาเฉพาะช่องที่แก้ก็ได้ */
export const profileSelfUpdate = z
  .object({
    display_name: z
      .string()
      .trim()
      .min(1, 'กรุณากรอกชื่อที่แสดง')
      .max(60, 'ไม่เกิน 60 ตัวอักษร'),
    first_name: optionalText(60),
    last_name: optionalText(60),
    phone: z
      .string()
      .trim()
      .nullish()
      .transform((v) => v || null)
      .refine((v) => !v || /^0\d{8,9}$/.test(v), 'เบอร์โทรไม่ถูกต้อง'),
    birth_date: birthDate,
    gender: z
      .enum(['male', 'female', 'other', 'unspecified'])
      .nullish()
      .transform((v) => v ?? null),
    line_id: optionalText(40).refine(
      (v) => !v || /^@?[A-Za-z0-9._-]+$/.test(v),
      'LINE ID ไม่ถูกต้อง',
    ),
    facebook_url: optionalText(200).refine(
      (v) =>
        !v ||
        /^https:\/\/(www\.|m\.|web\.)?(facebook\.com|fb\.com|fb\.me)\/\S+$/.test(
          v,
        ),
      'ใส่ลิงก์ facebook.com เท่านั้น (ขึ้นต้น https://)',
    ),
    marketing_consent: z.boolean(),
    /** รูปโปรไฟล์ใน bucket avatars: <user_id>/<uuid>.webp (API ตรวจว่าเป็นโฟลเดอร์ของผู้เรียก) */
    avatar_path: z
      .string()
      .regex(/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|png|jpg)$/, 'ไฟล์รูปไม่ถูกต้อง')
      .nullish()
      .transform((v) => v ?? null),
  })
  .partial();

/** แอดมินแก้ได้ทุกช่อง รวมชื่อผู้ใช้และอีเมล (PATCH /admin/customers/:id) */
export const profileAdminUpdate = profileSelfUpdate.extend({
  username: usernameRule
    .nullish()
    .or(z.literal('').transform(() => null))
    .optional(),
  email: z.email('อีเมลไม่ถูกต้อง').max(200).optional(),
});

/** ตั้งชื่อผู้ใช้ครั้งแรก (POST /me/username) */
export const usernameSet = z.object({ username: usernameRule });

/** กฎรหัสผ่านใหม่ — ตรงกับ passwordRule หน้าสมัคร (password-strength.tsx) */
export const newPasswordRule = z
  .string()
  .min(8, 'รหัสผ่านอย่างน้อย 8 ตัวอักษร')
  .max(72, 'รหัสผ่านยาวเกินไป')
  .regex(/[A-Za-z]/, 'ต้องมีตัวอักษร')
  .regex(/\d/, 'ต้องมีตัวเลข');

/** ลูกค้าเปลี่ยนรหัสผ่านเอง (POST /me/password) ต้องใส่รหัสเดิม */
export const passwordChange = z
  .object({
    current_password: z.string().min(1, 'กรุณากรอกรหัสผ่านเดิม').max(72),
    new_password: newPasswordRule,
  })
  .refine((v) => v.current_password !== v.new_password, {
    path: ['new_password'],
    message: 'รหัสใหม่ต้องไม่ซ้ำกับรหัสเดิม',
  });

/** คำที่ต้องพิมพ์ยืนยันก่อนลบบัญชี (หน้าเว็บ account-delete.tsx และ API POST /me/delete ใช้ค่าเดียวกัน) */
export const DELETE_CONFIRM_WORD = 'ลบบัญชี';

/** ลบบัญชีของตัวเอง: พิมพ์คำยืนยัน + รหัสผ่าน (บัญชีที่สมัครด้วยโซเชียลอย่างเดียวไม่ต้องใส่) */
export const accountDelete = z.object({
  confirm: z.literal(DELETE_CONFIRM_WORD, 'พิมพ์คำยืนยันให้ถูกต้อง'),
  password: z.string().max(72).optional(),
});

/** ข้อความภาษาไทยของแต่ละช่อง (ใช้แสดงประวัติการแก้ไข) */
export const PROFILE_FIELD_LABEL: Record<string, string> = {
  username: 'ชื่อผู้ใช้',
  display_name: 'ชื่อที่แสดง',
  first_name: 'ชื่อจริง',
  last_name: 'นามสกุล',
  email: 'อีเมล',
  phone: 'เบอร์โทร',
  birth_date: 'วันเกิด',
  gender: 'เพศ',
  line_id: 'LINE ID',
  facebook_url: 'Facebook',
  marketing_consent: 'รับข่าวสาร',
  avatar_path: 'รูปโปรไฟล์',
  password: 'รหัสผ่าน',
  banned: 'ระงับบัญชี',
  deleted: 'ลบบัญชี',
  role: 'ตำแหน่ง',
};

export const GENDER_LABEL: Record<string, string> = {
  male: 'ชาย',
  female: 'หญิง',
  other: 'อื่นๆ',
  unspecified: 'ไม่ระบุ',
};
