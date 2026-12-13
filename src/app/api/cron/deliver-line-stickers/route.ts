import { errorResponse, json } from '../../../../common/http/http';
import { requireEnv } from '../../../../config/env.validation';
import { runLineStickerDelivery } from '../../../../modules/line-stickers/line-sticker-delivery';
import { safeEqual } from '../../../../shared/security/services/crypto.service';

export const dynamic = 'force-dynamic';
export const maxDuration = 180;

export async function GET(request: Request) {
  try {
    if (!safeEqual(request.headers.get('authorization') ?? '', `Bearer ${requireEnv('CRON_SECRET')}`)) {
      return json(null, { status: 401 });
    }
    return json(await runLineStickerDelivery());
  } catch (error) {
    return errorResponse(error);
  }
}
