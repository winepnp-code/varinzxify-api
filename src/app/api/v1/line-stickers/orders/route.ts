import { after } from 'next/server';
import { dispatch } from '../../../../../app.module';
import { logger } from '../../../../../common/logger/logger';
import { runLineStickerDelivery } from '../../../../../modules/line-stickers/line-sticker-delivery';

export const maxDuration = 180;

export async function POST(request: Request) {
  const response = await dispatch(request, ['line-stickers', 'orders']);
  if (response.ok) {
    const { data } = await response.clone().json() as { data: { order_id: string } };
    after(() => runLineStickerDelivery(data.order_id).catch(() => logger.warn('line_sticker.delivery_pending', { orderId: data.order_id })));
  }
  return response;
}
