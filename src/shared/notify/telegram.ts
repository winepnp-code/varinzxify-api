import { env } from '../../config/env.validation';
import { readSetting } from '../../modules/settings/read-setting';

/**
 * ส่งข้อความเข้า Telegram ของร้าน (Bot API sendMessage)
 *   token = env TELEGRAM_BOT_TOKEN (ฝั่ง API เท่านั้น) · chat id = ค่าตั้ง telegram (/admin/settings/telegram)
 *   เรียกจาก: คิว outbox ชนิด 'telegram' (premium/premium.outbox.ts) และปุ่มทดสอบ POST /admin/telegram/test
 * ข้อความทุกอันสร้างในฐานข้อมูล/รายงานโดยไม่มีค่าความลับ (รหัสผ่าน PIN โค้ด ลิงก์)
 */
export async function sendTelegram(text: string, opts: { chatId?: string; fetch?: typeof fetch } = {}) {
  const token = env().TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('ยังไม่ได้ตั้ง TELEGRAM_BOT_TOKEN ที่ API');
  const chatId = opts.chatId ?? (await readSetting('telegram')).chat_id;
  if (!chatId) throw new Error('ยังไม่ได้ตั้ง chat id ที่ /admin/settings/telegram');
  const res = await (opts.fetch ?? fetch)(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  // ข้อความผิดพลาดจาก Telegram ไม่มี token (ไม่ใส่ URL ลงข้อความ)
  if (!res.ok || !body.ok) throw new Error(`Telegram: ${body.description ?? res.status}`);
}
