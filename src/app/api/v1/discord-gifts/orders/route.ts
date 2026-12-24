import { after } from 'next/server';
import { dispatch } from '../../../../../app.module';
import { logger } from '../../../../../common/logger/logger';
import { workDiscordGifts } from '../../../../../modules/discord-gifts/discord-gift-delivery';

export const maxDuration = 60;

/** ซื้อ Discord Gift · จ่ายสำเร็จแล้วส่งคำสั่งให้ผู้ให้บริการทันที ไม่ต้องรอ cron */
export async function POST(request: Request) {
  const response = await dispatch(request, ['discord-gifts', 'orders']);
  if (response.ok) {
    const { data } = await response.clone().json() as { data: { order_id: string } };
    after(() => workDiscordGifts(data.order_id).catch(() => logger.warn('discord_gift.delivery_pending', { orderId: data.order_id })));
  }
  return response;
}
