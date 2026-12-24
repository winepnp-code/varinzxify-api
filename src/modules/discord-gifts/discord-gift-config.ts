import { requireEnv } from '../../config/env.validation';
import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { cached } from '../../shared/cache/cache';
import { decryptSecret } from '../../shared/security/services/crypto.service';

/**
 * การเชื่อมต่อ Discord Gift Partner: ค่าที่บันทึกจากหลังบ้านมาก่อน ไม่มีค่อยใช้ env (DISCORD_GIFT_*)
 *   บันทึกที่ /admin/discord-gifts → discord-gift-connection.ts → ตาราง discord_gift_connection (เข้ารหัส)
 */
export const DISCORD_ENABLED_CACHE = 'cms:v1:discord-gift-enabled';

const NO_TABLE = new Set(['PGRST205', '42P01']);

type Row = { api_key_enc: string | null; webhook_secret_enc: string | null; enabled: boolean };

export async function discordGiftConfig() {
  const result = await db().from('discord_gift_connection')
    .select('api_key_enc,webhook_secret_enc,enabled').eq('id', true).limit(1);
  // ฐานข้อมูลยังไม่ได้รัน migration ของร้านนี้ (ไม่มีตาราง) = ร้านปิด · งานตั้งเวลาข้ามเงียบ ๆ ไม่ error
  if (result.error && NO_TABLE.has(result.error.code)) return { apiKey: null, webhookSecret: null, enabled: false };
  const [row] = unwrap<Row[]>(result);
  const read = (value: string | null | undefined) => value ? decryptSecret(value, requireEnv('INVENTORY_ENCRYPTION_KEY')) : null;
  return {
    apiKey: read(row?.api_key_enc) ?? (process.env.DISCORD_GIFT_API_KEY || null),
    // ไม่มีก็ขายได้: ระบบถามผลจากผู้ให้บริการเองเป็นรอบ (webhook แค่ทำให้ได้ลิงก์เร็วขึ้น)
    webhookSecret: read(row?.webhook_secret_enc) ?? (process.env.DISCORD_GIFT_WEBHOOK_SECRET || null),
    enabled: row ? row.enabled : process.env.DISCORD_GIFT_ENABLED === 'true',
  };
}

const encryptionReady = () => Buffer.from(process.env.INVENTORY_ENCRYPTION_KEY ?? '', 'base64').length === 32;

/** หน้าร้าน Discord เปิดอยู่ไหม → เมนูหน้าเว็บ (settings.service.ts) · อ่านไม่ได้ = ถือว่าปิด ไม่ให้หน้าร้านทั้งเว็บล้ม */
export async function discordGiftEnabled() {
  return cached(DISCORD_ENABLED_CACHE, 60, async () => {
    const config = await discordGiftConfig();
    return config.enabled && Boolean(config.apiKey) && encryptionReady();
  }).catch(() => false);
}
