import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret, encryptSecret } from '../../shared/security/services/crypto.service';
import { readSetting } from '../settings/read-setting';

const inputSchema = z.object({ api_key: z.string().trim().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/) });
const balanceSchema = z.object({
  ok: z.literal(true),
  balance: z.number().nonnegative(),
  currency: z.literal('THB'),
  resellerRates: z.record(
    z.string().regex(/^[1-9]\d{0,5}$/),
    z.number().positive().max(1_000_000),
  ).optional(),
});

function requireOwner(actor: Actor | null) {
  const owner = requirePermission(actor, 'settings.manage');
  if (!owner.roles.includes('super_admin')) throw errors.forbidden();
  return owner;
}

export const nethinatConnection = {
  async status(actor: Actor | null) {
    requireOwner(actor);
    const [credentials, telegram] = await Promise.all([
      db().from('nethinat_credentials').select('id').eq('id', true).limit(1),
      readSetting('telegram'),
    ]);
    return { configured: unwrap(credentials).length > 0, low_balance_baht: telegram.nethinat_low_balance_baht };
  },

  async save(actor: Actor | null, input: unknown) {
    const owner = requireOwner(actor);
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw errors.badRequest('กรุณากรอก API Key ของ Nethinat ให้ถูกต้อง');
    unwrap(await db().from('nethinat_credentials').upsert({
      id: true,
      api_key_enc: encryptSecret(parsed.data.api_key, requireEnv('INVENTORY_ENCRYPTION_KEY')),
      updated_by: owner.userId,
      updated_at: new Date().toISOString(),
    }).select('id').single());
    return { configured: true };
  },

  async test(actor: Actor | null) {
    requireOwner(actor);
    const result = await readNethinatBalance();
    if (result.rates.length) await syncNethinatRates(result.rates);
    return result;
  },

  async balance(actor: Actor | null) {
    requireOwner(actor);
    return readNethinatBalance();
  },
};

export async function syncNethinatRates(rates: Awaited<ReturnType<typeof readNethinatBalance>>['rates']) {
  const { error } = await db().rpc('sync_line_sticker_costs', { p_rates: rates });
  if (error) throw error;
}

export async function nethinatKey() {
  const [row] = unwrap<{ api_key_enc: string }[]>(await db().from('nethinat_credentials').select('api_key_enc').eq('id', true).limit(1));
  if (!row) throw errors.conflict('nethinat_key_required', 'กรุณาบันทึก API Key ก่อนทดสอบ');
  try {
    return decryptSecret(row.api_key_enc, requireEnv('INVENTORY_ENCRYPTION_KEY'));
  } catch {
    throw new AppError(502, 'nethinat_key_unreadable', 'อ่านคีย์ Nethinat ไม่สำเร็จ กรุณาตรวจคีย์เข้ารหัสที่ API แล้วบันทึก API Key ใหม่');
  }
}

/** เรียก Nethinat จากฝั่ง API เท่านั้น จำกัดปลายทางและป้องกันส่งคีย์ผ่าน redirect */
export async function nethinatRequest(path: 'balance' | 'order' | 'order_status', body?: Record<string, string>, key?: string) {
  return fetch(`https://api.nethinatservice.com/partner/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-API-Key': key ?? await nethinatKey(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(path === 'order' ? 125_000 : 10_000),
    cache: 'no-store',
    redirect: 'error',
  });
}

export async function readNethinatBalance() {
  // อ่านยอดเครดิตจาก Nethinat โดยไม่สร้างรายการสั่งซื้อ
  let response: Response;
  try {
    response = await nethinatRequest('balance');
  } catch (error) {
    if (error instanceof AppError) throw error;
    const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined;
    if (cause?.code === 'EACCES' || cause?.code === 'EPERM') {
      throw new AppError(502, 'nethinat_network_blocked', 'เครือข่ายของ API ไม่อนุญาตให้เชื่อมต่อ Nethinat');
    }
    throw new AppError(502, 'nethinat_unavailable', 'ติดต่อ Nethinat ไม่สำเร็จ กรุณาตรวจการเชื่อมต่อของ API');
  }
  if (response.status === 401 || response.status === 403) {
    throw errors.unprocessable('nethinat_access_denied', `Nethinat ปฏิเสธการเชื่อมต่อ (HTTP ${response.status}) กรุณาตรวจ API Key และ IP Whitelist`);
  }
  if (!response.ok) {
    throw new AppError(502, 'nethinat_unavailable', `Nethinat ตอบ HTTP ${response.status} กรุณาลองใหม่`);
  }
  const result = balanceSchema.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new AppError(502, 'nethinat_bad_response', 'Nethinat ส่งข้อมูลยอดเครดิตในรูปแบบที่ไม่รองรับ');
  // เรทจากผู้ให้บริการเป็นบาท แปลงเป็นสตางค์ก่อนส่งให้หน้าตั้งค่า
  const rates = Object.entries(result.data.resellerRates ?? {}).map(([coins, baht]) => ({
    coins: Number(coins),
    cost_satang: Math.round(baht * 100),
  }));
  return { balance: result.data.balance, currency: result.data.currency, rates };
}

export async function queueNethinatBalanceAlert(balanceBaht: number) {
  const { data, error } = await db().rpc('queue_nethinat_balance_alert', { p_balance_satang: Math.round(balanceBaht * 100) });
  if (error) throw error;
  return data as string | null;
}
