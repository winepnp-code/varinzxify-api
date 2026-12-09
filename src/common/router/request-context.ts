import type { CartOwner } from '../../modules/cart';
import { safeEqual } from '../../shared/security/services/crypto.service';
import { type Actor, actorFromRequest } from '../guards/actor.guard';
import { clientIp } from '../guards/rate-limit.guard';
import { errors } from '../http/http';

/**
 * Trusted callers (the web storefront's server) authenticate with X-Internal-Key = INTERNAL_API_KEY.
 * Only for them do we accept X-Client-Ip, so rate limits apply to the real shopper and not the web server.
 * Anyone else gets the IP from the platform's own headers.
 */
export function isInternalCall(headers: Headers): boolean {
  const expected = process.env.INTERNAL_API_KEY;
  const given = headers.get('x-internal-key');
  return Boolean(expected && given && safeEqual(given, expected));
}

export function requestIp(headers: Headers): string {
  if (isInternalCall(headers)) {
    const forwarded = headers.get('x-client-ip')?.trim();
    if (forwarded) return forwarded.slice(0, 64);
  }
  return clientIp(headers);
}

/** Anonymous cart token: random secret the storefront keeps in an httpOnly cookie and forwards here */
const CART_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

export class RequestContext {
  readonly url: URL;
  readonly ip: string;
  private actorPromise?: Promise<Actor | null>;
  private bodyPromise?: Promise<unknown>;

  constructor(
    readonly request: Request,
    readonly params: Record<string, string>,
  ) {
    this.url = new URL(request.url);
    this.ip = requestIp(request.headers);
  }

  /** Query string as a plain object (what the services' list/filter methods take) */
  get query(): Record<string, string> {
    return Object.fromEntries(this.url.searchParams);
  }

  /** Signed-in user from Authorization: Bearer <supabase access token>, verified with Supabase; null if anonymous */
  actor(): Promise<Actor | null> {
    this.actorPromise ??= actorFromRequest(this.request);
    return this.actorPromise;
  }

  async body<T = unknown>(): Promise<T> {
    this.bodyPromise ??= this.request.json().catch(() => {
      throw errors.badRequest('รูปแบบข้อมูลไม่ถูกต้อง (ต้องเป็น JSON)');
    });
    return (await this.bodyPromise) as T;
  }

  text(): Promise<string> {
    return this.request.text();
  }

  /** Anonymous cart token from X-Cart-Token, if well-formed */
  cartToken(): string | null {
    const token = this.request.headers.get('x-cart-token');
    return token && CART_TOKEN.test(token) ? token : null;
  }

  /** Cart owner: the signed-in user, otherwise the anonymous cart token */
  async cartOwner(): Promise<CartOwner | null> {
    const actor = await this.actor();
    if (actor) return { userId: actor.userId };
    const token = this.cartToken();
    return token ? { anonToken: token } : null;
  }

  /** Cart owner that must exist: signed in, or an X-Cart-Token was sent */
  async requireCartOwner(): Promise<CartOwner> {
    const owner = await this.cartOwner();
    if (!owner)
      throw errors.badRequest('ไม่พบตะกร้า (ต้องเข้าสู่ระบบหรือส่ง X-Cart-Token)');
    return owner;
  }

  /** Path parameter that the route pattern guarantees exists */
  param(name: string): string {
    const v = this.params[name];
    if (v === undefined) throw errors.notFound();
    return v;
  }
}
