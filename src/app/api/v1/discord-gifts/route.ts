import { after } from 'next/server';
import { dispatch } from '../../../../app.module';
import { logger } from '../../../../common/logger/logger';
import { refreshDiscordGiftShop } from '../../../../modules/discord-gifts/discord-gift-catalog';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** รายการสินค้า Discord · ตอบก่อน แล้วค่อยดึงราคา/สถานะบอทใหม่เบื้องหลัง (discord-gift-catalog.ts) */
export async function GET(request: Request) {
  const response = await dispatch(request, ['discord-gifts']);
  after(() => refreshDiscordGiftShop().catch(() => logger.warn('discord_gift.shop_refresh_failed')));
  return response;
}
