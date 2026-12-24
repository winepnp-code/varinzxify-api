import { after } from 'next/server';
import { dispatch } from '../../../../../../app.module';
import { logger } from '../../../../../../common/logger/logger';
import { workDiscordGifts } from '../../../../../../modules/discord-gifts/discord-gift-delivery';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** หน้าสถานะของลูกค้า · ยังไม่จบ = ถามผลจากผู้ให้บริการเบื้องหลัง (คิวกันถามถี่เองทุก 20 วินาที) */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const response = await dispatch(request, ['discord-gifts', 'orders', id]);
  if (response.ok) {
    const { data } = await response.clone().json() as { data: { status: string } };
    if (['queued', 'processing', 'review'].includes(data.status)) {
      after(() => workDiscordGifts(id).catch(() => logger.warn('discord_gift.delivery_pending', { orderId: id })));
    }
  }
  return response;
}
