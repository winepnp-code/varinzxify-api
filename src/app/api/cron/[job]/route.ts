type P<T> = { params: Promise<T> };
import { runJob } from '../../../../jobs';
import { safeEqual } from '../../../../shared/security/services/crypto.service';
import { requireEnv } from '../../../../config/env.validation';
import { errorResponse, json } from '../../../../common/http/http';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Vercel Cron เรียกด้วย Authorization: Bearer <CRON_SECRET> */
export async function GET(request: Request, { params }: P<{ job: string }>) {
  try {
    const auth = request.headers.get('authorization') ?? '';
    if (!safeEqual(auth, `Bearer ${requireEnv('CRON_SECRET')}`))
      return json(null, { status: 401 });
    const result = await runJob((await params).job);
    return result === null ? json(null, { status: 404 }) : json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
