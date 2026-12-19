import { checkTenantRoute } from '../../modules/rental/tenant';
import { type LIMITS, rateLimit } from '../guards/rate-limit.guard';
import { AppError, errorResponse, errors, json } from '../http/http';
import { logIgnoredPriceFields, securityLog } from '../logger/security-log';
import { notifySiteChange } from '../../shared/notify/site-change';

import { RequestContext } from './request-context';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteOptions {
  /** HTTP status on success (default 200; 201 for created) */
  status?: number;
  /** Cache-Control header (default: no-store, private) */
  cache?: string;
  /** Per-route rate limit bucket, keyed by user when signed in, otherwise by IP */
  rate?: keyof typeof LIMITS;
  /** Handler returns { items, meta }: send items as data and meta alongside */
  paged?: boolean;
}

export type Handler = (ctx: RequestContext) => Promise<unknown>;

export interface Route extends RouteOptions {
  method: Method;
  pattern: string;
  segments: string[];
  handler: Handler;
}

export const PUBLIC_CACHE = (seconds: number) =>
  `public, s-maxage=${seconds}, stale-while-revalidate=${seconds * 5}`;
/** ?limit= as a positive integer, capped at 50 */
export const limitParam = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 50) : fallback;
};

const NO_STORE = 'no-store, private';

/** Build routes for one area: r.get("/orders/:id", handler) */
export function routes(prefix = '') {
  const list: Route[] = [];
  const add =
    (method: Method) =>
    (pattern: string, handler: Handler, options: RouteOptions = {}) => {
      const full = `${prefix}${pattern}`.replace(/\/+$/, '') || '/';
      list.push({
        method,
        pattern: full,
        segments: full.split('/').filter(Boolean),
        handler,
        ...options,
      });
    };
  return {
    list,
    get: add('GET'),
    post: add('POST'),
    put: add('PUT'),
    patch: add('PATCH'),
    delete: add('DELETE'),
  };
}

function match(route: Route, parts: string[]): Record<string, string> | null {
  if (route.segments.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const seg = route.segments[i]!;
    const part = parts[i]!;
    if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(part);
    else if (seg !== part) return null;
  }
  return params;
}

/** Static segments beat :params, so /admin/r/:resource/meta wins over /admin/r/:resource/:id */
function specificity(route: Route): number {
  return route.segments.reduce(
    (n, s, i) => n + (s.startsWith(':') ? 0 : 2 ** (route.segments.length - i)),
    0,
  );
}

export type Resolved =
  | { route: Route; params: Record<string, string> }
  | { route: null; allowed: string[] };

/** Find the route for METHOD + path segments; if the path exists under other methods, list them */
export function resolve(
  table: Route[],
  method: string,
  path: string[],
): Resolved {
  const allowed = new Set<string>();
  for (const route of table) {
    const params = match(route, path);
    if (!params) continue;
    if (route.method === method) return { route, params };
    allowed.add(route.method);
  }
  return { route: null, allowed: [...allowed] };
}

export function sortRoutes(all: Route[]): Route[] {
  return [...all].sort((a, b) => specificity(b) - specificity(a));
}

export function createRouter(all: Route[]) {
  const table = sortRoutes(all);

  return async function dispatch(
    request: Request,
    path: string[],
  ): Promise<Response> {
    const found = resolve(table, request.method.toUpperCase(), path);
    if (found.route) {
      const { route, params } = found;
      const ctx = new RequestContext(request, params);
      try {
        if (route.rate) {
          const actor = await ctx.actor();
          const r = await rateLimit(
            route.rate,
            actor ? `u:${actor.userId}` : `ip:${ctx.ip}`,
          );
          if (!r.ok) throw errors.tooMany(r.retryAfterSeconds);
        }
        if (process.env.RENTAL_TENANT) await checkTenantRoute(route.method,route.pattern);
        // ด่านกลางของ API หลังบ้าน (ข้อ 9): ไม่ล็อกอิน = 401 · ไม่ใช่พนักงาน (หรือ super admin ยังไม่ยืนยัน 2FA) = 403
        // ตรวจก่อนโค้ดของ route ใดๆ (ตรวจรูปแบบข้อมูล/หาข้อมูล) — สิทธิ์รายเมนูยังตรวจซ้ำใน service ด้วย requirePermission
        if (isAdminRoute(route.pattern)) {
          const actor = await ctx.actor();
          if (!actor) throw errors.unauthorized();
          if (actor.mfaRequired || !actor.roles.some((r) => STAFF_ROLES.has(r)))
            throw errors.forbidden();
        }
        // คำสั่งซื้อ/ตะกร้า/ซื้อทันที: ราคาคิดจากฐานข้อมูลเท่านั้น ถ้าหน้าเว็บส่งราคามา = บันทึก log แล้วไม่ใช้ (ข้อ 19)
        if (route.method !== 'GET' && isPurchaseRoute(route.pattern)) {
          const body = await ctx.body().catch(() => null);
          const actor = await ctx.actor();
          logIgnoredPriceFields(body, {
            ip: ctx.ip,
            userId: actor?.userId,
            method: route.method,
            path: ctx.url.pathname,
          });
        }
        const result = await route.handler(ctx);
        // บันทึกการใช้งานหลังบ้าน (ผ่านด่านสิทธิ์ใน service แล้ว) → common/logger/security-log.ts
        if (isAdminRoute(route.pattern)) {
          const actor = await ctx.actor();
          securityLog('admin_access', {
            ip: ctx.ip,
            userId: actor?.userId,
            method: route.method,
            path: ctx.url.pathname,
          });
          // แจ้ง Telegram "[อัปเดตเว็บ]" เมื่อทีมงานแก้หน้าเว็บ → shared/notify/site-change.ts (พลาด = ไม่กระทบคำขอ)
          if (actor && route.method !== 'GET')
            await notifySiteChange({
              actorId: actor.userId,
              method: route.method,
              pattern: route.pattern,
              params: ctx.params,
            });
        }
        if (result instanceof Response) return result;
        const headers = { 'Cache-Control': route.cache ?? NO_STORE };
        if (route.status === 204)
          return new Response(null, { status: 204, headers });
        if (route.paged) {
          const { items, meta } = result as { items: unknown; meta: unknown };
          return json(items, { meta, status: route.status ?? 200, headers });
        }
        return json(result ?? null, { status: route.status ?? 200, headers });
      } catch (err) {
        await logDenied(err, ctx, route.method);
        return errorResponse(err);
      }
    }
    if (found.allowed.length) {
      return Response.json(
        { error: { code: 'method_not_allowed', message: 'ไม่รองรับเมธอดนี้' } },
        { status: 405, headers: { Allow: found.allowed.join(', ') } },
      );
    }
    return Response.json(
      { error: { code: 'not_found', message: 'ไม่พบ endpoint นี้' } },
      { status: 404 },
    );
  };
}

/** ถูกปฏิเสธสิทธิ์ / โดนจำกัด / ยอดเงินไม่ตรง → บันทึก log ความปลอดภัย (ไม่มีข้อมูลลับ) */
async function logDenied(err: unknown, ctx: RequestContext, method: string) {
  if (!(err instanceof AppError)) return;
  const event =
    err.status === 401
      ? 'unauthorized'
      : err.status === 403
        ? 'forbidden'
        : err.status === 429
          ? 'rate_limited'
          : err.code === 'amount_mismatch'
            ? 'price_mismatch'
            : null;
  if (!event) return;
  const actor = await ctx.actor().catch(() => null);
  securityLog(event, {
    ip: ctx.ip,
    userId: actor?.userId,
    method,
    path: ctx.url.pathname,
    detail: err.code,
  });
}

/** endpoint ที่สร้างคำสั่งซื้อหรือใส่ของลงตะกร้า (ตรวจช่องราคาที่หน้าเว็บส่งมา) */
function isPurchaseRoute(pattern: string) {
  return (
    pattern === '/orders' ||
    pattern.startsWith('/cart') ||
    pattern.includes('/buy') ||
    pattern.endsWith('/checkout') ||
    pattern.endsWith('/orders')
  ) && !pattern.startsWith('/admin');
}

/** บทบาทที่เข้าหลังบ้านได้ (ตรงกับ worklist.service.ts requireStaff และ canAccessBackOffice ฝั่งหน้าเว็บ) */
const STAFF_ROLES = new Set(['super_admin', 'admin', 'secretary']);
const isAdminRoute = (pattern: string) =>
  pattern === '/admin' || pattern.startsWith('/admin/');
