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

type StoredBot = { encrypted_token?: string; bot_username?: string };

async function storedBot(): Promise<StoredBot | null> {
  const { data, error } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', secretKey)
    .maybeSingle();
  if (error) throw error;
  return (data?.value as StoredBot | null) ?? null;
}

async function storedToken() {
  return (await storedBot())?.encrypted_token;
}

/**
 * สถานะบอตของร้าน (หน้า /admin/settings/telegram) — ไม่ส่งโทเคนออกไป
 *   source: admin = ร้านบันทึกเองจากหลังบ้าน · environment = ใช้ TELEGRAM_BOT_TOKEN ของเซิร์ฟเวอร์ · none = ยังไม่ตั้ง
 *   bot: ชื่อบอตที่จำไว้ตอนบันทึก (ให้ผู้เช่าเห็นว่าเชื่อมบอตตัวไหนอยู่)
 */
export async function telegramTokenStatus() {
  const stored = await storedBot();
  const source = stored?.encrypted_token
    ? ('admin' as const)
    : env().TELEGRAM_BOT_TOKEN
      ? ('environment' as const)
      : ('none' as const);
  return {
    source,
    canStore: Boolean(env().INVENTORY_ENCRYPTION_KEY),
    bot: source === 'admin' ? (stored?.bot_username ?? null) : null,
  };
}

export async function saveTelegramToken(input: unknown, actorId: string) {
  const { token } = tokenInput.parse(input);
  const key = env().INVENTORY_ENCRYPTION_KEY;
  if (!key)
    throw errors.badRequest('ตั้ง INVENTORY_ENCRYPTION_KEY ที่ API ก่อนบันทึกโทเคน');
  const encryptedToken = encryptSecret(token, key);
  // ตรวจกับ Telegram ก่อนบันทึก (โทเคนผิด = ไม่ทับของเดิม) + จำชื่อบอตไว้แสดง
  const me = (await telegramRequest(fetch, token, 'getMe')) as { username?: string } | undefined;
  const botUsername = typeof me?.username === 'string' ? me.username.slice(0, 64) : null;
  unwrap(
    await db()
      .from('store_settings')
      .upsert({
        key: secretKey,
        value: { encrypted_token: encryptedToken, ...(botUsername ? { bot_username: botUsername } : {}) },
        is_public: false,
        updated_by: actorId,
      })
      .select('key')
      .single(),
  );
  return { source: 'admin' as const, canStore: true, bot: botUsername };
}

/** ลบโทเคนที่ร้านบันทึกไว้ (เปลี่ยนบอต/เลิกใช้) → กลับไปใช้ TELEGRAM_BOT_TOKEN ของเซิร์ฟเวอร์ถ้ามี */
export async function removeTelegramToken() {
  const { error } = await db().from('store_settings').delete().eq('key', secretKey);
  if (error) throw error;
  return telegramTokenStatus();
}

/** โทเคนที่ใช้ส่งจริง: ที่ร้านบันทึกไว้ก่อน แล้วจึง env */
async function activeToken(useEnvToken = false) {
  const encryptedToken = useEnvToken ? undefined : await storedToken();
  const token = encryptedToken
    ? decryptSecret(encryptedToken, requireEnv('INVENTORY_ENCRYPTION_KEY'))
    : env().TELEGRAM_BOT_TOKEN;
  if (!token)
    throw errors.badRequest('ยังไม่ได้ตั้ง Bot Token ที่ /admin/settings/telegram');
  return token;
}

export type TelegramChat = { id: string; title: string; type: string };

/**
 * หาห้องที่บอตได้รับข้อความล่าสุด (Bot API getUpdates) → ให้ผู้เช่ากด "ใช้ห้องนี้" แทนการหา Chat ID เอง
 *   เรียกจาก: GET /admin/telegram/chats (premium.controller.ts)
 *   บอตในกลุ่มที่เปิด privacy mode เห็นแค่คำสั่ง → ให้ผู้ใช้พิมพ์ /start@ชื่อบอต ในกลุ่มก่อน
 *   คืนแค่ id ชื่อห้อง และชนิด (ไม่ส่งข้อความในแชตออกไป)
 */
export async function findTelegramChats(opts: { fetch?: typeof fetch } = {}): Promise<TelegramChat[]> {
  const updates = (await telegramRequest(opts.fetch ?? fetch, await activeToken(), 'getUpdates', {
    limit: 100,
  })) as Array<Record<string, { chat?: { id?: number; type?: string; title?: string; username?: string; first_name?: string } } | undefined>> | undefined;
  const chats = new Map<string, TelegramChat>();
  // ล่าสุดก่อน
  for (const update of [...(updates ?? [])].reverse()) {
    const holder = update.message ?? update.channel_post ?? update.my_chat_member ?? update.edited_message ?? update.edited_channel_post;
    const chat = holder?.chat;
    if (typeof chat?.id !== 'number' || chats.has(String(chat.id))) continue;
    chats.set(String(chat.id), {
      id: String(chat.id),
      title: String(chat.title ?? chat.username ?? chat.first_name ?? 'แชต').slice(0, 80),
      type: String(chat.type ?? 'unknown'),
    });
  }
  return [...chats.values()].slice(0, 10);
}

async function telegramRequest(
  request: typeof fetch,
  token: string,
  method: 'getMe' | 'sendMessage' | 'getUpdates',
  body?: object,
): Promise<unknown> {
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
    result?: unknown;
  } | null;
  if (!response.ok || !result?.ok) {
    throw errors.badRequest(
      method === 'getMe'
        ? 'Telegram ตรวจสอบบอตไม่สำเร็จ กรุณาตรวจโทเคนจาก BotFather'
        : method === 'getUpdates'
          ? response.status === 409
            ? 'บอตนี้ถูกตั้ง webhook ไว้กับระบบอื่น จึงค้นห้องอัตโนมัติไม่ได้ ให้กรอก Chat ID เอง'
            : 'อ่านข้อความล่าสุดของบอตไม่สำเร็จ ลองอีกครั้ง'
          : 'ส่งข้อความไม่สำเร็จ กรุณาตรวจโทเคน Chat ID และสิทธิ์ของบอตในแชต',
    );
  }
  return result.result;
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
  const token = await activeToken(opts.useEnvToken);
  const chatId = opts.chatId ?? (await readSetting('telegram')).chat_id;
  if (!chatId)
    throw errors.badRequest('ยังไม่ได้ตั้ง Chat ID ที่ /admin/settings/telegram');
  await telegramRequest(opts.fetch ?? fetch, token, 'sendMessage', {
    chat_id: chatId,
    text: text.slice(0, 4000),
    disable_web_page_preview: true,
  });
}
