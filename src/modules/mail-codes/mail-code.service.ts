/**
 * รับรหัสยืนยันจากอีเมล — ลูกค้าเลือกบริการ + กรอกอีเมลบัญชี → รหัส/ลิงก์ยืนยันล่าสุด
 *
 *   หน้าร้าน: GET /mail-codes (บริการที่เปิด) · POST /mail-codes/lookup { service, email }
 *   หลังบ้าน: /admin/mail-codes/inbox (ตั้งกล่องอีเมล บันทึกแล้วล็อก) · /admin/mail-codes/lookups (ประวัติค้น)
 *
 * สิทธิ์ค้น (ค่าตั้ง mail_codes.public_access):
 *   ปิด (ค่าเริ่มต้น) = ต้องเข้าสู่ระบบ และอีเมลนั้นต้องอยู่ในบัญชีที่ร้านส่งมอบให้ลูกค้าคนนี้ (ยังไม่หมดอายุ)
 *   เปิด = ใครก็ค้นได้ (จำกัดโดเมนอีเมลด้วย email_domains ได้)
 * ทุกครั้งบันทึกใน mail_code_lookups · ส่งกลับแค่รหัส/ลิงก์ ไม่ส่งเนื้อหาอีเมล
 */
import { z } from 'zod';

import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import {
  decryptSecret,
  encryptSecret,
} from '../../shared/security/services/crypto.service';

import {
  extractCode,
  extractLink,
  fromService,
  htmlToText,
  MAIL_SERVICES,
  mailService,
} from './mail-code.registry';
import { inboxRow, searchMail, testInbox } from './mail-inbox';

export const UNLOCK_PHRASE = 'ปลดล็อก';

export type MailCodeSettings = {
  enabled: boolean;
  public_access: boolean;
  window_minutes: number;
  email_domains: string;
} & Record<string, unknown>;

export async function mailCodeSettings(): Promise<MailCodeSettings> {
  const { data } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', 'mail_codes')
    .maybeSingle();
  const v = (data?.value ?? {}) as Partial<MailCodeSettings>;
  return {
    ...v,
    enabled: v.enabled === true,
    public_access: v.public_access === true,
    window_minutes: Math.min(60, Math.max(5, Number(v.window_minutes ?? 15))),
    email_domains: String(v.email_domains ?? ''),
  };
}

/** บริการที่เปิดอยู่ (ไม่มีค่าในตั้งค่า = เปิด) */
const serviceOn = (s: MailCodeSettings, key: string) => s[key] !== false;

const lookupInput = z.object({
  service: z.string().trim().min(1).max(40),
  email: z.email('อีเมลไม่ถูกต้อง').trim().toLowerCase().max(254),
});

export const mailInboxInput = z.object({
  host: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9.-]{3,253}$/, 'host ไม่ถูกต้อง เช่น imap.gmail.com'),
  port: z.coerce.number().int().min(1).max(65535).default(993),
  secure: z.boolean().default(true),
  username: z.string().trim().min(1, 'กรอกชื่อผู้ใช้/อีเมล').max(254),
  password: z.string().min(1, 'กรอกรหัสผ่าน').max(500),
  mailbox: z.string().trim().min(1).max(200).default('INBOX'),
});

/** อีเมลนี้อยู่ในบัญชีที่ร้านส่งมอบให้ลูกค้าคนนี้ไหม (ถอดรหัสเฉพาะของลูกค้าคนนี้ ยังไม่หมดอายุ) */
async function ownsAccountEmail(userId: string, email: string) {
  const { data: orders } = await db()
    .from('orders')
    .select('id')
    .eq('user_id', userId)
    .in('status', ['delivered', 'processing'])
    .order('created_at', { ascending: false })
    .limit(200);
  const orderIds = ((orders ?? []) as { id: string }[]).map((o) => o.id);
  if (!orderIds.length) return false;
  const { data: items } = await db()
    .from('order_items')
    .select('id')
    .in('order_id', orderIds);
  const itemIds = ((items ?? []) as { id: string }[]).map((i) => i.id);
  if (!itemIds.length) return false;
  const { data: secrets } = await db()
    .from('inventory')
    .select('secret_ciphertext, account_expires_at')
    .in('delivered_order_item_id', itemIds)
    .eq('status', 'delivered');
  const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
  const now = Date.now();
  // ต้องเป็นอีเมลทั้งคำ (a@x.com ต้องไม่ตรงกับ ba@x.com)
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const whole = new RegExp(
    `(^|[^a-z0-9._%+-])${escaped}($|[^a-z0-9.-]|\\.(?![a-z0-9]))`,
    'i',
  );
  for (const s of (secrets ?? []) as {
    secret_ciphertext: string;
    account_expires_at: string | null;
  }[]) {
    // หมดอายุแล้ว (สิ้นวันที่หมดอายุ) = ไม่ให้รับรหัส
    if (
      s.account_expires_at &&
      new Date(s.account_expires_at).getTime() + 86_400_000 < now
    )
      continue;
    try {
      if (whole.test(decryptSecret(s.secret_ciphertext, key))) return true;
    } catch {
      // ข้อมูลเสีย → ข้าม
    }
  }
  return false;
}

async function logLookup(
  userId: string | null,
  email: string,
  service: string,
  result: string,
  ip: string,
) {
  await db()
    .from('mail_code_lookups')
    .insert({ user_id: userId, email, service, result, ip });
}

function requireOwner(actor: Actor | null) {
  const a = requirePermission(actor, 'settings.manage');
  if (!a.roles.includes('super_admin')) throw errors.forbidden();
  return a;
}

const mask = (s: string) => {
  const [name = '', domain] = s.split('@');
  const m =
    name.length <= 2
      ? '••'
      : `${name.slice(0, 2)}${'•'.repeat(Math.min(6, name.length - 2))}`;
  return domain ? `${m}@${domain}` : m;
};

export const mailCodeService = {
  /** GET /mail-codes — หน้า /code: เปิดไหม ต้องเข้าสู่ระบบไหม บริการไหนใช้ได้ */
  async config() {
    const s = await mailCodeSettings();
    return {
      enabled: s.enabled,
      login_required: !s.public_access,
      window_minutes: s.window_minutes,
      services: MAIL_SERVICES.filter((x) => serviceOn(s, x.key)).map((x) => ({
        key: x.key,
        label: x.label,
        hint: x.hint,
      })),
    };
  },

  /** POST /mail-codes/lookup — ค้นรหัส/ลิงก์ล่าสุดของบริการนี้ที่ส่งถึงอีเมลนี้ */
  async lookup(actor: Actor | null, input: unknown, ip: string) {
    const s = await mailCodeSettings();
    if (!s.enabled)
      throw errors.unprocessable('mail_codes_disabled', 'ระบบรับรหัสยืนยันปิดอยู่');
    const { service: key, email } = lookupInput.parse(input);
    const service = mailService(key);
    if (!service || !serviceOn(s, key))
      throw errors.unprocessable('mail_service_invalid', 'ไม่รองรับบริการนี้');

    // ---- สิทธิ์ ----
    if (!s.public_access) {
      const a = requireActor(actor);
      const staff = a.permissions.has('orders.manage');
      if (!staff && !(await ownsAccountEmail(a.userId, email))) {
        await logLookup(a.userId, email, key, 'denied', ip);
        throw new AppError(
          403,
          'mail_not_owned',
          'อีเมลนี้ไม่อยู่ในบัญชีที่คุณซื้อไว้ (หรือหมดอายุแล้ว)',
        );
      }
    } else {
      const domains = s.email_domains
        .split(/[\s,]+/)
        .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
        .filter(Boolean);
      if (domains.length && !domains.includes(email.split('@')[1] ?? '')) {
        await logLookup(actor?.userId ?? null, email, key, 'denied', ip);
        throw new AppError(403, 'mail_not_owned', 'อีเมลนี้ไม่ใช่บัญชีของร้าน');
      }
    }

    // ---- ค้นกล่องอีเมล ----
    const since = new Date(Date.now() - s.window_minutes * 60_000);
    let mails;
    try {
      mails = await searchMail({ email, since });
    } catch (err) {
      logger.error('mail_codes.search_failed', {
        err: err instanceof Error ? err.message : String(err),
      });
      await logLookup(actor?.userId ?? null, email, key, 'error', ip);
      throw new AppError(
        503,
        'mail_unavailable',
        'ตอนนี้ค้นอีเมลไม่ได้ กรุณาลองใหม่อีกครั้ง หรือติดต่อร้าน',
      );
    }
    const latest = mails
      .filter(
        (m) =>
          m.date.getTime() >= since.getTime() && fromService(service, m.from),
      )
      .sort((a, b) => b.date.getTime() - a.date.getTime());

    for (const m of latest) {
      const text = `${m.text}\n${m.html ? htmlToText(m.html) : ''}`;
      const code = extractCode(service, m.subject, text);
      const link = extractLink(service, m.html, m.text);
      if (!code && !link) continue; // อีเมลอื่นของบริการ (เช่น ใบเสร็จ) → ดูฉบับถัดไป
      await logLookup(actor?.userId ?? null, email, key, 'found', ip);
      return {
        found: true as const,
        service: key,
        code,
        link,
        received_at: m.date.toISOString(),
        expires_at: new Date(
          m.date.getTime() + s.window_minutes * 60_000,
        ).toISOString(),
      };
    }
    await logLookup(actor?.userId ?? null, email, key, 'not_found', ip);
    return {
      found: false as const,
      service: key,
      code: null,
      link: null,
      received_at: null,
      expires_at: null,
      message: `ไม่พบอีเมลรหัสจาก ${service.label} ภายใน ${s.window_minutes} นาทีล่าสุด — กดส่งรหัสในแอปก่อน แล้วรอสักครู่ค่อยค้นหาอีกครั้ง`,
    };
  },

  // -------------------------------------------------------------------
  // หลังบ้าน /admin/mail-codes
  // -------------------------------------------------------------------
  /** GET /admin/mail-codes/inbox — ไม่คืนรหัสผ่าน */
  async inboxStatus(actor: Actor | null) {
    const a = requirePermission(actor, 'settings.manage');
    const row = await inboxRow();
    return {
      configured: Boolean(row),
      host: row?.host ?? null,
      port: row?.port ?? null,
      secure: row?.secure ?? true,
      username: row ? mask(row.username) : null,
      mailbox: row?.mailbox ?? null,
      locked: row?.locked ?? false,
      locked_at: row?.locked_at ?? null,
      updated_at: row?.updated_at ?? null,
      can_edit: a.roles.includes('super_admin'),
      unlock_phrase: UNLOCK_PHRASE,
    };
  },

  /** PUT /admin/mail-codes/inbox — บันทึกแล้วล็อกทันที (super_admin) */
  async saveInbox(actor: Actor | null, input: unknown) {
    const a = requireOwner(actor);
    const data = mailInboxInput.parse(input);
    const row = await inboxRow();
    if (row?.locked)
      throw errors.conflict(
        'mail_inbox_locked',
        'กล่องอีเมลถูกล็อกอยู่ ต้องปลดล็อกก่อนแก้ไข',
      );
    const now = new Date().toISOString();
    unwrap(
      await db()
        .from('mail_inbox')
        .upsert(
          {
            id: 'main',
            host: data.host,
            port: data.port,
            secure: data.secure,
            username: data.username,
            password_enc: encryptSecret(
              data.password,
              requireEnv('INVENTORY_ENCRYPTION_KEY'),
            ),
            mailbox: data.mailbox,
            locked: true,
            locked_at: now,
            locked_by: a.userId,
            updated_by: a.userId,
            updated_at: now,
          },
          { onConflict: 'id' },
        )
        .select('id'),
    );
    logger.info('mail_codes.inbox_saved', { actor: a.userId });
    return { ok: true, locked: true };
  },

  /** POST /admin/mail-codes/inbox/unlock — ต้องพิมพ์ "ปลดล็อก" (super_admin) + แจ้งเตือน super_admin ทุกคน */
  async unlockInbox(actor: Actor | null, input: unknown) {
    const a = requireOwner(actor);
    const { confirm } = z.object({ confirm: z.string().trim() }).parse(input);
    if (confirm !== UNLOCK_PHRASE)
      throw errors.badRequest(`พิมพ์คำว่า "${UNLOCK_PHRASE}" เพื่อยืนยัน`);
    const row = await inboxRow();
    if (!row) throw errors.notFound('กล่องอีเมล');
    if (!row.locked) return { ok: true, locked: false };
    unwrap(
      await db()
        .from('mail_inbox')
        .update({
          locked: false,
          updated_by: a.userId,
          updated_at: new Date().toISOString(),
        })
        .eq('id', 'main')
        .select('id'),
    );
    const { data: owners } = await db()
      .from('user_roles')
      .select('user_id')
      .eq('role_code', 'super_admin');
    const ids = [
      ...new Set(
        ((owners ?? []) as { user_id: string }[]).map((o) => o.user_id),
      ),
    ];
    if (ids.length)
      await db()
        .from('notifications')
        .insert(
          ids.map((user_id) => ({
            user_id,
            type: 'security',
            title: 'กล่องอีเมลรับรหัสถูกปลดล็อก',
            body: `ปลดล็อกโดย ${a.email ?? a.userId} — ถ้าไม่ได้ทำเอง ให้เปลี่ยนรหัสผ่านอีเมลทันที`,
            link: '/admin/mail-codes',
          })),
        );
    logger.warn('mail_codes.inbox_unlocked', { actor: a.userId });
    return { ok: true, locked: false };
  },

  /** POST /admin/mail-codes/inbox/test — ล็อกอิน IMAP จริง */
  async testInbox(actor: Actor | null) {
    requirePermission(actor, 'settings.manage');
    return testInbox();
  },

  /** GET /admin/mail-codes/lookups — ประวัติค้นรหัสล่าสุด 100 รายการ */
  async lookups(actor: Actor | null) {
    requirePermission(actor, 'orders.manage');
    const { data } = await db()
      .from('mail_code_lookups')
      .select('id, user_id, email, service, result, ip, created_at')
      .order('created_at', { ascending: false })
      .limit(100);
    return (data ?? []) as {
      id: number;
      user_id: string | null;
      email: string;
      service: string;
      result: 'found' | 'not_found' | 'denied' | 'error';
      ip: string | null;
      created_at: string;
    }[];
  },
};
