/**
 * ข้อมูลเชื่อมต่อ wePAY (ชื่อผู้ใช้ / รหัสผ่าน / รหัสลับ webhook / IP เซิร์ฟเวอร์)
 *
 * มาได้ 2 ทาง (เลือกตามลำดับ):
 *   1) env ของเซิร์ฟเวอร์ API (WEPAY_USERNAME, WEPAY_PASSWORD, WEPAY_CALLBACK_SECRET, WEPAY_SERVER_IP)
 *      = ล็อกถาวร แก้ได้ที่เซิร์ฟเวอร์เท่านั้น
 *   2) เจ้าของร้านตั้งเองในหลังบ้าน /admin/game-topup → ตาราง provider_credentials
 *      รหัสผ่าน/รหัสลับเข้ารหัส AES-256-GCM ด้วย INVENTORY_ENCRYPTION_KEY · บันทึกแล้วล็อกทันที
 *
 * ใช้ที่: wepay.client.ts (เรียก API), wepay.callback.ts (ตรวจรหัสลับ), game-topup.connection.ts (หลังบ้าน)
 * ห้ามส่งค่าที่ได้จากไฟล์นี้กลับไปหน้าเว็บ
 */
import { isIP } from 'node:net';

import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret } from '../../shared/security/services/crypto.service';

export type WepayCredentials = {
  source: 'env' | 'admin';
  username: string;
  password: string;
  callbackSecret: string;
  serverIp: string | null;
  locked: boolean;
};

export type CredentialRow = {
  provider: string;
  username: string;
  password_enc: string;
  callback_secret_enc: string;
  server_ip: string | null;
  locked: boolean;
  locked_at: string | null;
  locked_by: string | null;
  updated_at: string;
};

/** ตั้งค่าผ่าน env อยู่ไหม (ถ้าใช่ หลังบ้านแก้ไม่ได้) */
export const wepayFromEnv = () => Boolean(process.env.WEPAY_USERNAME);

/** ห้ามส่งค่าตั้งผิดชนิดที่อาจมีข้อมูลลับกลับไปในช่อง IP */
export function registeredIpValue(ip: string | null | undefined) {
  const value = ip?.trim();
  return value && isIP(value) ? value : null;
}

/** ตัวตรวจ VPS อ่านเฉพาะ IP จากแหล่งเดียวกับการ์ด wePAY โดยไม่โหลดรหัสผ่าน */
export async function registeredWepayIp(): Promise<string | null> {
  if (wepayFromEnv()) return registeredIpValue(process.env.WEPAY_SERVER_IP);
  const { data, error } = await db()
    .from('provider_credentials')
    .select('server_ip')
    .eq('provider', 'wepay')
    .abortSignal(AbortSignal.timeout(3_000))
    .maybeSingle();
  if (error) throw error;
  return registeredIpValue(data?.server_ip);
}

let cache: { at: number; value: WepayCredentials | null } | undefined;
/** เรียกหลังบันทึก/ปลดล็อก (และในเทสต์) */
export function clearWepayCredentialsCache() {
  cache = undefined;
}

export async function credentialRow(): Promise<CredentialRow | null> {
  const { data, error } = await db()
    .from('provider_credentials')
    .select('*')
    .eq('provider', 'wepay')
    .maybeSingle();
  if (error) throw error;
  return (data as CredentialRow | null) ?? null;
}

/** ข้อมูลเชื่อมต่อที่ใช้งานอยู่ → null = ยังไม่ได้ตั้ง/ตั้งไม่ครบ */
export async function wepayCredentials(): Promise<WepayCredentials | null> {
  if (wepayFromEnv()) {
    const e = process.env;
    if (!e.WEPAY_PASSWORD || (e.WEPAY_CALLBACK_SECRET ?? '').length < 16)
      return null;
    return {
      source: 'env',
      username: e.WEPAY_USERNAME!,
      password: e.WEPAY_PASSWORD,
      callbackSecret: e.WEPAY_CALLBACK_SECRET!,
      serverIp: e.WEPAY_SERVER_IP || null,
      locked: true,
    };
  }
  if (cache && cache.at > Date.now() - 30_000) return cache.value;
  const row = await credentialRow();
  let value: WepayCredentials | null = null;
  if (row) {
    const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
    value = {
      source: 'admin',
      username: row.username,
      password: decryptSecret(row.password_enc, key),
      callbackSecret: decryptSecret(row.callback_secret_enc, key),
      serverIp: row.server_ip,
      locked: row.locked,
    };
  }
  cache = { at: Date.now(), value };
  return value;
}
