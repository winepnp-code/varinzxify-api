import { logger } from '../../common/logger/logger';
import { env } from '../../config/env.validation';
import { getRedis } from '../../shared/cache/redis';
import { sendTelegram } from '../../shared/notify/telegram';
import { readSetting } from '../settings/read-setting';

/**
 * แจ้ง Telegram จากงาน monitor (เรียกจาก admin/system-monitor.ts → runMonitor ทุก 5 นาที)
 *   - ระบบมีปัญหา/กลับมาปกติ: ส่งตรง ไม่ผ่านคิว outbox (คิวอาจเป็นตัวที่เสียอยู่) · สวิตช์ on_system
 *   - ฐานข้อมูลล่ม: อ่านค่าตั้งไม่ได้ → ใช้ TELEGRAM_BOT_TOKEN + TELEGRAM_ALERT_CHAT_ID จาก env
 *     กันส่งถี่ด้วย Redis (ถ้ามี) หรือหน่วยความจำ: ครั้งแรก + ซ้ำทุก 1 ชม. + แจ้งเมื่อกลับมา
 *   - อัปเดตเวอร์ชัน: เทียบ VERCEL_GIT_COMMIT_SHA กับที่จำไว้ใน monitor_state · สวิตช์ on_deploy (ผ่านคิว)
 * ข้อความไม่มีค่าความลับ (รายละเอียดมาจากรายการตรวจของ monitor เท่านั้น)
 */

const DB_DOWN_KEY = 'vzx:monitor:db_down';
const DB_REPEAT_MS = 60 * 60_000;
const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z0-9_]{4,32})$/;
// สำรองเมื่อไม่มี Redis (อยู่ได้เท่าอายุ instance)
const memory = { downSince: 0, lastSent: 0 };

const now = () => Date.now();
// เวลาไทย 19/12/2026 10:43:34 (ปี ค.ศ. ให้ตรงกับข้อความจากฐานข้อมูล tg_time())
const timeTh = (at: number) =>
  new Date(at).toLocaleString('en-GB', { timeZone: 'Asia/Bangkok', hour12: false }).replace(',', '');

/** ส่งข้อความ "ระบบมีปัญหา/กลับมาปกติ" เข้าห้องร้าน (ถ้าเปิดสวิตช์) · พลาด = แค่ลง log */
export async function sendSystemTelegram(text: string) {
  try {
    const s = await readSetting('telegram');
    if (!s.enabled || !s.on_system || !s.chat_id) return false;
    await sendTelegram(`[ระบบ]\n${text}\nเว็บไซต์: ${env().SITE_URL}`);
    return true;
  } catch {
    logger.warn('monitor.telegram_failed');
    return false;
  }
}

/** ข้อความอัปเดตเวอร์ชัน · null = ไม่ต้องแจ้ง (ครั้งแรกที่เห็น/เวอร์ชันเดิม) — ทดสอบใน monitor-telegram.spec.ts */
export function deployMessage(prev: string | null | undefined, current: string | undefined, message?: string) {
  if (!current || !prev || prev === current) return null;
  const title = message?.split('\n')[0]?.trim().slice(0, 120);
  return [
    '[อัปเดตระบบ]',
    `เวอร์ชันใหม่ขึ้นแล้ว: ${current.slice(0, 7)} (เดิม ${prev.slice(0, 7)})`,
    ...(title ? [`รายการ: ${title}`] : []),
    `เวลา: ${timeTh(now())}`,
  ].join('\n');
}

/** ตัดสินว่าตอนฐานข้อมูลล่มควรส่งไหม (ส่งครั้งแรก + ซ้ำทุก 1 ชม.) — ทดสอบใน spec */
export function shouldAlertDown(lastSent: number, at: number) {
  return !lastSent || at - lastSent >= DB_REPEAT_MS;
}

function fallbackTarget() {
  const chatId = env().TELEGRAM_ALERT_CHAT_ID;
  if (!env().TELEGRAM_BOT_TOKEN || !chatId || !CHAT_ID.test(chatId)) return null;
  return chatId;
}

async function readDown(): Promise<{ downSince: number; lastSent: number }> {
  const redis = getRedis();
  if (redis) {
    try {
      const raw = await redis.get(DB_DOWN_KEY);
      return raw ? (JSON.parse(raw) as typeof memory) : { downSince: 0, lastSent: 0 };
    } catch {
      /* Redis ใช้ไม่ได้ → ใช้หน่วยความจำ */
    }
  }
  return { ...memory };
}

async function writeDown(value: { downSince: number; lastSent: number } | null) {
  memory.downSince = value?.downSince ?? 0;
  memory.lastSent = value?.lastSent ?? 0;
  const redis = getRedis();
  if (!redis) return;
  try {
    if (value) await redis.set(DB_DOWN_KEY, JSON.stringify(value), 'PX', 24 * 60 * 60_000);
    else await redis.del(DB_DOWN_KEY);
  } catch {
    /* ไม่เป็นไร ใช้หน่วยความจำแทน */
  }
}

/** ฐานข้อมูลล่ม (runMonitor เรียกก่อน return) → แจ้งผ่าน env token + chat สำรอง */
export async function alertDatabaseDown(detail: string) {
  const chatId = fallbackTarget();
  if (!chatId) return false;
  const state = await readDown();
  const at = now();
  if (!shouldAlertDown(state.lastSent, at)) return false;
  const since = state.downSince || at;
  try {
    await sendTelegram(
      [
        '[เว็บล่ม]',
        `ฐานข้อมูลใช้งานไม่ได้: ${detail}`,
        `เริ่มเมื่อ: ${timeTh(since)}`,
        state.lastSent ? '(ยังไม่หาย · แจ้งซ้ำทุก 1 ชม.)' : 'ลูกค้าจะสั่งซื้อ/เติมเงินไม่ได้จนกว่าจะกลับมา',
        `เว็บไซต์: ${env().SITE_URL}`,
      ].join('\n'),
      { chatId, useEnvToken: true },
    );
    await writeDown({ downSince: since, lastSent: at });
    return true;
  } catch {
    logger.warn('monitor.db_down_telegram_failed');
    // จำเวลาเริ่มล่มไว้ รอบหน้าลองส่งใหม่
    await writeDown({ downSince: since, lastSent: state.lastSent });
    return false;
  }
}

/** ฐานข้อมูลกลับมาแล้ว → ถ้าเคยแจ้งว่าล่ม ส่ง "กลับมาปกติ" ไปห้องเดิม */
export async function alertDatabaseRecovered() {
  const state = await readDown();
  if (!state.downSince) return false;
  await writeDown(null);
  const chatId = fallbackTarget();
  if (!chatId || !state.lastSent) return false;
  try {
    const minutes = Math.max(1, Math.round((now() - state.downSince) / 60_000));
    await sendTelegram(
      `[เว็บกลับมาปกติ]\nฐานข้อมูลกลับมาใช้งานได้แล้ว (ล่มประมาณ ${minutes} นาที)\nเวลา: ${timeTh(now())}`,
      { chatId, useEnvToken: true },
    );
    return true;
  } catch {
    logger.warn('monitor.db_recovered_telegram_failed');
    return false;
  }
}
