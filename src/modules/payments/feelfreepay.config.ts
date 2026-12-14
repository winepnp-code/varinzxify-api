import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { env, requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import {
  decryptSecret,
  encryptSecret,
} from '../../shared/security/services/crypto.service';

const KEY = 'feelfreepay_credentials';
const stored = z.object({
  enabled: z.boolean().default(false),
  token_enc: z.string().optional(),
  query_key_enc: z.string().optional(),
});
const saveInput = z.object({
  enabled: z.boolean().optional(),
  token: z.string().trim().min(1).max(2048).optional(),
  query_key: z.string().trim().min(1).max(2048).optional(),
});

const callbackUrl = () =>
  `${env().API_URL.replace(/\/+$/, '')}/api/webhooks/feelfreepay`;

async function readFeelFreePayConfig() {
  const { data, error } = await db()
    .from('store_settings')
    .select('value, updated_at')
    .eq('key', KEY)
    .maybeSingle();
  if (error) throw error;
  return { row: stored.parse(data?.value ?? {}), updatedAt: data?.updated_at as string | undefined };
}

// ใช้เงื่อนไขเดียวกันตอนแสดงสถานะหลังบ้านและตอนออก QR เติมเครดิต
// ต้องอ่านคีย์ตรวจยอดได้ด้วย จึงจะรับรายการใหม่ได้
function walletSetup(row: z.infer<typeof stored>) {
  const issues: string[] = [];
  const backgroundUrl = callbackUrl();
  if (!row.token_enc) issues.push('ยังไม่ได้บันทึก Merchant Token');
  if (!row.query_key_enc) issues.push('ยังไม่ได้บันทึก Secret Key สำหรับ Query');
  if (new URL(backgroundUrl).protocol !== 'https:')
    issues.push('ต้องตั้ง API_URL เป็น URL สาธารณะ HTTPS เพื่อรับผลการชำระเงิน');
  if (!row.token_enc || !row.query_key_enc) return { issues, config: null };
  try {
    const key = requireEnv('INVENTORY_ENCRYPTION_KEY');
    const token = decryptSecret(row.token_enc, key);
    decryptSecret(row.query_key_enc, key);
    return { issues, config: issues.length ? null : { token, backgroundUrl } };
  } catch {
    issues.push('อ่านคีย์ FeelFreePay ไม่ได้ โปรดตรวจสอบคีย์เข้ารหัสบนเซิร์ฟเวอร์');
    return { issues, config: null };
  }
}

function publicStatus(row: z.infer<typeof stored>) {
  const url = callbackUrl();
  return {
    enabled: row.enabled,
    has_token: Boolean(row.token_enc),
    has_query_key: Boolean(row.query_key_enc),
    wallet_issues: walletSetup(row).issues,
    callback_url: url,
    verify_url: `${url}/verify`,
  };
}

export const feelFreePaySettings = {
  async status(actor: Actor | null) {
    requirePermission(actor, 'payments.manage');
    return publicStatus((await readFeelFreePayConfig()).row);
  },
  async save(actor: Actor | null, input: unknown) {
    const admin = requirePermission(actor, 'payments.manage');
    const data = saveInput.parse(input);
    const { row, updatedAt } = await readFeelFreePayConfig();
    const enabled = data.enabled ?? row.enabled;
    const encryptionKey = () => requireEnv('INVENTORY_ENCRYPTION_KEY');
    if (data.token) row.token_enc = encryptSecret(data.token, encryptionKey());
    if (data.query_key)
      row.query_key_enc = encryptSecret(data.query_key, encryptionKey());
    if (enabled) {
      if (!row.token_enc || !row.query_key_enc)
        throw errors.badRequest('กรุณาตั้ง Merchant Token และ Secret Key ให้ครบ');
      if (new URL(callbackUrl()).protocol !== 'https:')
        throw errors.badRequest(
          'ตั้ง URL สาธารณะของ API เป็น HTTPS ก่อนเปิด FeelFreePay',
        );
      decryptSecret(row.token_enc, encryptionKey());
      decryptSecret(row.query_key_enc, encryptionKey());
    }
    row.enabled = enabled;
    const table = db().from('store_settings');
    const record = { key: KEY, value: row, is_public: false, updated_by: admin.userId };
    const result = await (updatedAt
      ? table.update(record).eq('key', KEY).eq('updated_at', updatedAt)
      : table.insert(record)).select('key').maybeSingle();
    if (result.error?.code === '23505' || (!result.error && !result.data))
      throw errors.conflict('settings_changed', 'การตั้งค่า FeelFreePay ถูกเปลี่ยนแล้ว กรุณาโหลดหน้าใหม่');
    unwrap(result);
    return publicStatus(row);
  },
};

export async function feelFreePayForCheckout() {
  const { row } = await readFeelFreePayConfig();
  if (!row.enabled) return null;
  if (!row.token_enc) throw errors.badRequest('FeelFreePay ยังตั้งค่าไม่ครบ');
  return {
    token: decryptSecret(row.token_enc, requireEnv('INVENTORY_ENCRYPTION_KEY')),
    backgroundUrl: callbackUrl(),
  };
}

export async function feelFreePayWalletConfig() {
  const { row } = await readFeelFreePayConfig();
  return walletSetup(row).config;
}

export async function feelFreePayQueryKey() {
  const { row } = await readFeelFreePayConfig();
  if (!row.query_key_enc)
    throw errors.badRequest('FeelFreePay ยังไม่ได้ตั้ง Secret Key');
  return decryptSecret(
    row.query_key_enc,
    requireEnv('INVENTORY_ENCRYPTION_KEY'),
  );
}
