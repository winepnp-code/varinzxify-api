import { type NextRequest, NextResponse } from 'next/server';

import { rateLimit } from './common/guards/rate-limit.guard';
import { isInternalCall, requestIp } from './common/router/request-context';

/** CORS: อนุญาตเฉพาะโดเมนหน้าร้าน — API ใช้ Bearer token (ไม่ใช้ cookie) จึงไม่เสี่ยง CSRF */
const ALLOWED = new Set([process.env.SITE_URL ?? 'http://localhost:3000']);

export async function proxy(request: NextRequest) {
  const origin = request.headers.get('origin');
  const allowed = origin && ALLOWED.has(origin);
  const headers = new Headers();
  if (allowed) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
    headers.set(
      'Access-Control-Allow-Methods',
      'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    );
    headers.set(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Idempotency-Key, X-Cart-Token',
    );
    headers.set('Access-Control-Max-Age', '600');
  }
  if (request.method === 'OPTIONS')
    return new NextResponse(null, { status: allowed ? 204 : 403, headers });

  // จำกัดความถี่ทุก endpoint ต่อ IP — ยกเว้น health และคำขอจากเซิร์ฟเวอร์หน้าร้าน
  // (หน้าร้านส่ง IP จริงของลูกค้ามา และแต่ละ endpoint ที่เขียนข้อมูลมีขีดจำกัดของตัวเองอยู่แล้ว)
  const path = request.nextUrl.pathname;
  if (path !== '/api/v1/health' && !isInternalCall(request.headers)) {
    const rl = await rateLimit('api', requestIp(request.headers));
    if (!rl.ok) {
      headers.set('Retry-After', String(rl.retryAfterSeconds));
      return NextResponse.json(
        {
          error: {
            code: 'rate_limited',
            message: 'เรียกใช้งานถี่เกินไป กรุณาลองใหม่',
          },
        },
        { status: 429, headers },
      );
    }
  }
  const res = NextResponse.next();
  headers.forEach((v, k) => res.headers.set(k, v));
  return res;
}

export const config = { matcher: ['/api/v1/:path*'] };
