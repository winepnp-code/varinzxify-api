/**
 * ตั้งค่าการเชื่อมต่อ wePAY เองในหลังบ้าน (/admin/game-topup) แบบ "บันทึกแล้วล็อก"
 *
 *   GET  /admin/game-topup/connection          สถานะ (ไม่คืนรหัสผ่าน) + IP เซิร์ฟเวอร์ตอนนี้เทียบกับ IP ที่ลงทะเบียน
 *   PUT  /admin/game-topup/connection          บันทึก { username, password, server_ip } → ล็อกทันที (super_admin)
 *   POST /admin/game-topup/connection/unlock   ปลดล็อกเพื่อแก้ไข ต้องพิมพ์ "ปลดล็อก" (super_admin) + แจ้งเตือน super_admin ทุกคน
 *   POST /admin/game-topup/connection/test     ทดสอบเชื่อมต่อ (เช็กยอดเงิน) ใช้ได้ตอนล็อก
 *
 * ล็อก 2 ชั้น: API ปฏิเสธเมื่อล็อก + trigger ในฐานข้อมูล (provider_credentials_guard) ปฏิเสธซ้ำ
 * ทุกการเปลี่ยนแปลงบันทึกใน audit_logs (ตัดรหัสผ่านออก)
 */
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { encryptSecret } from '../../shared/security/services/crypto.service';

import { publicApiUrl, wepay } from './wepay.client';
import {
  clearWepayCredentialsCache,
  credentialRow,
  wepayFromEnv,
} from './wepay.credentials';
import { wepayFetch, wepayProxyUrl } from './wepay.http';

export const UNLOCK_PHRASE = 'ปลดล็อก';

export const wepayConnectionInput = z.object({
  username: z.string().trim().min(1, 'กรอกชื่อผู้ใช้ wePAY').max(100),
  password: z.string().min(1, 'กรอกรหัสผ่าน wePAY').max(200),
  server_ip: z
    .string()
    .trim()
    .refine((v) => isIP(v) !== 0, 'IP ไม่ถูกต้อง (เช่น 203.0.113.10)'),
});

/** เฉพาะเจ้าของระบบ (super_admin) ที่มีสิทธิ์ตั้งค่า แก้/ปลดล็อกการเชื่อมต่อได้ */
function requireOwner(actor: Actor | null) {
  const a = requirePermission(actor, 'settings.manage');
  if (!a.roles.includes('super_admin')) throw errors.forbidden();
  return a;
}

let ipCache: { at: number; ip: string | null } | undefined;
/**
 * IP ขาออกของเซิร์ฟเวอร์ API ตอนนี้ (ค่าที่ wePAY เห็น) — ถามบริการสาธารณะ ส่งไปแค่คำขอเปล่า ไม่มีข้อมูลร้าน
 * ตั้งบริการอื่นได้ด้วย env SERVER_IP_ECHO_URL (ต้องตอบ JSON { ip })
 * ตั้ง WEPAY_PROXY_URL → ถามผ่าน proxy เดียวกับที่เรียก wePAY = ได้ IP คงที่ที่ wePAY เห็นจริง (wepay.http.ts)
 */
export async function serverOutboundIp(): Promise<string | null> {
  if (ipCache && ipCache.at > Date.now() - 300_000) return ipCache.ip;
  let ip: string | null = null;
  try {
    const res = await wepayFetch(
      process.env.SERVER_IP_ECHO_URL || 'https://api.ipify.org?format=json',
      {
        signal: AbortSignal.timeout(5_000),
        cache: 'no-store',
      },
    );
    const body = (await res.json()) as { ip?: unknown };
    ip = typeof body.ip === 'string' && isIP(body.ip) ? body.ip : null;
  } catch {
    ip = null;
  }
  ipCache = { at: Date.now(), ip };
  return ip;
}
export function clearServerIpCache() {
  ipCache = undefined;
}

const mask = (s: string) =>
  s.length <= 3
    ? '•••'
    : `${s.slice(0, 2)}${'•'.repeat(Math.min(6, s.length - 3))}${s.slice(-1)}`;

export const wepayConnection = {
  async status(actor: Actor | null) {
    const a = requirePermission(actor, 'orders.manage');
    const fromEnv = wepayFromEnv();
    const row = fromEnv ? null : await credentialRow();
    const registered = fromEnv
      ? process.env.WEPAY_SERVER_IP || null
      : (row?.server_ip ?? null);
    const current = await serverOutboundIp();
    const api = publicApiUrl();
    return {
      source: fromEnv
        ? ('env' as const)
        : row
          ? ('admin' as const)
          : ('none' as const),
      configured: fromEnv
        ? Boolean(
            process.env.WEPAY_PASSWORD &&
            (process.env.WEPAY_CALLBACK_SECRET ?? '').length >= 16,
          )
        : Boolean(row),
      username: fromEnv
        ? mask(process.env.WEPAY_USERNAME ?? '')
        : row
          ? mask(row.username)
          : null,
      server_ip: registered,
      current_ip: current,
      // true = เรียก wePAY ผ่าน proxy IP คงที่ (env WEPAY_PROXY_URL) · ไม่ส่ง URL/รหัส proxy ไปหน้าเว็บ
      via_proxy: wepayProxyUrl() !== null,
      // ไม่รู้ IP ตอนนี้ = null (ตรวจไม่ได้) · ต่างกัน = wePAY จะปฏิเสธ (รหัส 20005)
      ip_match: registered && current ? registered === current : null,
      locked: fromEnv ? true : (row?.locked ?? false),
      locked_at: row?.locked_at ?? null,
      updated_at: row?.updated_at ?? null,
      can_edit:
        !fromEnv &&
        a.roles.includes('super_admin') &&
        a.permissions.has('settings.manage'),
      api_url: api,
      api_public: !/localhost|127\.0\.0\.1/.test(api),
      unlock_phrase: UNLOCK_PHRASE,
    };
  },

  async save(actor: Actor | null, input: unknown) {
    const a = requireOwner(actor);
    if (wepayFromEnv())
      throw errors.conflict(
        'managed_by_env',
        'ตั้งค่าผ่าน env ของเซิร์ฟเวอร์อยู่ แก้ในหลังบ้านไม่ได้',
      );
    const data = wepayConnectionInput.parse(input);
    const row = await credentialRow();
    if (row?.locked)
      throw errors.conflict(
        'provider_locked',
        'การเชื่อมต่อถูกล็อกอยู่ ต้องปลดล็อกก่อนแก้ไข',
      );
    const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
    const now = new Date().toISOString();
    unwrap(
      await db()
        .from('provider_credentials')
        .upsert(
          {
            provider: 'wepay',
            username: data.username,
            password_enc: encryptSecret(data.password, key),
            // รหัสลับ webhook: สุ่มครั้งแรกแล้วใช้เดิม (wePAY ได้รับผ่าน resp_url ทุกรายการ ไม่ต้องตั้งที่ wePAY)
            callback_secret_enc:
              row?.callback_secret_enc ??
              encryptSecret(randomBytes(24).toString('hex'), key),
            server_ip: data.server_ip,
            locked: true,
            locked_at: now,
            locked_by: a.userId,
            updated_by: a.userId,
            updated_at: now,
          },
          { onConflict: 'provider' },
        )
        .select('provider'),
    );
    clearWepayCredentialsCache();
    logger.info('wepay.connection_saved', { actor: a.userId });
    return { ok: true, locked: true };
  },

  async unlock(actor: Actor | null, input: unknown) {
    const a = requireOwner(actor);
    if (wepayFromEnv())
      throw errors.conflict(
        'managed_by_env',
        'ตั้งค่าผ่าน env ของเซิร์ฟเวอร์อยู่ ปลดล็อกในหลังบ้านไม่ได้',
      );
    const { confirm } = z.object({ confirm: z.string().trim() }).parse(input);
    if (confirm !== UNLOCK_PHRASE)
      throw errors.badRequest(`พิมพ์คำว่า "${UNLOCK_PHRASE}" เพื่อยืนยัน`);
    const row = await credentialRow();
    if (!row) throw errors.notFound('การเชื่อมต่อ wePAY');
    if (!row.locked) return { ok: true, locked: false };
    unwrap(
      await db()
        .from('provider_credentials')
        .update({
          locked: false,
          updated_by: a.userId,
          updated_at: new Date().toISOString(),
        })
        .eq('provider', 'wepay')
        .select('provider'),
    );
    clearWepayCredentialsCache();
    // แจ้ง super_admin ทุกคน (ถ้าไม่ได้ทำเอง จะรู้ทันที)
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
            title: 'การเชื่อมต่อ wePAY ถูกปลดล็อก',
            body: `ปลดล็อกโดย ${a.email ?? a.userId} — ถ้าไม่ได้ทำเอง ให้เปลี่ยนรหัสผ่าน wePAY ทันที`,
            link: '/admin/game-topup',
          })),
        );
    logger.warn('wepay.connection_unlocked', { actor: a.userId });
    return { ok: true, locked: false };
  },

  async test(actor: Actor | null) {
    requirePermission(actor, 'orders.manage');
    try {
      const b = await wepay.balance();
      return {
        ok: true,
        balance_baht: b.available,
        message: 'เชื่อมต่อ wePAY สำเร็จ',
      };
    } catch (err) {
      return {
        ok: false,
        balance_baht: null,
        message: err instanceof Error ? err.message : 'เชื่อมต่อไม่สำเร็จ',
      };
    }
  },
};
