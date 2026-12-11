import { z } from 'zod';

import { errors, unwrap } from '../../common/http/http';
import { env, requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { readSetting } from '../../modules/settings/read-setting';
import {
  decryptSecret,
  encryptSecret,
} from '../security/services/crypto.service';

const secretKey = 'telegram_bot_credentials';
const tokenInput = z.object({
  token: z
    .string()
    .trim()
    .max(160)
    .regex(/^\d+:[\w-]{20,}$/, 'รูปแบบ Bot Token ไม่ถูกต้อง'),
});

async function storedToken() {
  const { data, error } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', secretKey)
    .maybeSingle();
  if (error) throw error;
  return (data?.value as { encrypted_token?: string } | null)?.encrypted_token;
}

export async function telegramTokenStatus() {
  const source = (await storedToken())
    ? ('admin' as const)
    : env().TELEGRAM_BOT_TOKEN
      ? ('environment' as const)
      : ('none' as const);
  return { source, canStore: Boolean(env().INVENTORY_ENCRYPTION_KEY) };
}

export async function saveTelegramToken(input: unknown, actorId: string) {
  const { token } = tokenInput.parse(input);
  const key = env().INVENTORY_ENCRYPTION_KEY;
  if (!key)
    throw errors.badRequest('ตั้ง INVENTORY_ENCRYPTION_KEY ที่ API ก่อนบันทึกโทเคน');
  const encryptedToken = encryptSecret(token, key);
  await telegramRequest(fetch, token, 'getMe');
  unwrap(
    await db()
      .from('store_settings')
      .upsert({
        key: secretKey,
        value: { encrypted_token: encryptedToken },
        is_public: false,
        updated_by: actorId,
      })
      .select('key')
      .single(),
  );
  return { source: 'admin' as const, canStore: true };
}

async function telegramRequest(
  request: typeof fetch,
  token: string,
  method: 'getMe' | 'sendMessage',
  body?: object,
) {
  let response: Response;
  try {
    response = await request(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw errors.badRequest('ติดต่อ Telegram ไม่สำเร็จ ลองอีกครั้ง');
  }
  const result = (await response.json().catch(() => null)) as {
    ok?: boolean;
  } | null;
  if (!response.ok || !result?.ok) {
    throw errors.badRequest(
      method === 'getMe'
        ? 'Telegram ตรวจสอบบอตไม่สำเร็จ กรุณาตรวจโทเคนจาก BotFather'
        : 'ส่งข้อความไม่สำเร็จ กรุณาตรวจโทเคน Chat ID และสิทธิ์ของบอตในแชต',
    );
  }
}

/**
 * ส่งข้อความเข้า Telegram ของร้าน (Bot API sendMessage)
 *   ใช้โทเคนที่บันทึกจากหลังบ้านก่อน แล้วจึงใช้ TELEGRAM_BOT_TOKEN จาก environment
 *   เรียกจาก: คิว outbox ชนิด 'telegram' (premium/premium.outbox.ts) และปุ่มทดสอบ POST /admin/telegram/test
 * ข้อความทุกอันสร้างในฐานข้อมูล/รายงานโดยไม่มีค่าความลับ (รหัสผ่าน PIN โค้ด ลิงก์)
 */
export async function sendTelegram(
  text: string,
  opts: {
    chatId?: string;
    fetch?: typeof fetch;
    /** ใช้แค่ TELEGRAM_BOT_TOKEN จาก env ไม่อ่านฐานข้อมูล (งาน monitor ตอนฐานข้อมูลล่ม ← admin/system-monitor.ts) */
    useEnvToken?: boolean;
  } = {},
) {
  const encryptedToken = opts.useEnvToken ? undefined : await storedToken();
  const token = encryptedToken
    ? decryptSecret(encryptedToken, requireEnv('INVENTORY_ENCRYPTION_KEY'))
    : env().TELEGRAM_BOT_TOKEN;
  if (!token)
    throw errors.badRequest('ยังไม่ได้ตั้ง Bot Token ที่ /admin/settings/telegram');
  const chatId = opts.chatId ?? (await readSetting('telegram')).chat_id;
  if (!chatId)
    throw errors.badRequest('ยังไม่ได้ตั้ง Chat ID ที่ /admin/settings/telegram');
  await telegramRequest(opts.fetch ?? fetch, token, 'sendMessage', {
    chat_id: chatId,
    text: text.slice(0, 4000),
    disable_web_page_preview: true,
  });
}
