import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { type Actor, requireActor, requirePermission } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret, encryptSecret, safeEqual } from '../../shared/security/services/crypto.service';
import { assertFeature, assertOrdersOpen } from '../settings/feature-gate';
import { discordGiftEnabled as enabled } from './discord-gift-config';

const origin = 'https://api-discordgift.nethinatservice.com';
const fields = 'sku,name,image_url,reference_satang,cost_satang,sale_satang,active,checked_at';
const table = () => db().from('discord_gift_catalog');
const jobs = () => db().from('discord_gift_jobs');
const tierPrices = new Map([[209,65],[250,70],[295,80],[339,100],[359,110],[380,120],[425,140],[459,160]]);
const skuCode = z.string().regex(/^\d{1,24}$/);
const money = z.number().int().positive().max(100_000_000);
const buyInput = z.object({ sku: skuCode, price_satang: money, request_id: z.uuid() });
const priceInput = z.object({ sku: skuCode, sale_satang: money, active: z.boolean() });
const providerProduct = z.object({ skuId: skuCode, productType: z.number(), nameTh: z.string().nullish(), nameEn: z.string().nullish(),
  previewUrl: z.string().nullish(), discordPriceThb: z.number().positive().optional(), resellerPriceThb: z.number().positive() });
const providerOrder = z.object({ orderNo: z.string().min(1), partnerRef: z.string(),
  status: z.enum(['queued','processing','completed','partial_completed','refunded']),
  giftUrl: z.string().nullish(), skuId: skuCode.optional(),
  items: z.array(z.object({ skuId: skuCode, giftUrl: z.string().nullish() })).optional(),
});

type Catalog = { sku: string; name: string; image_url: string | null; reference_satang: number | null; cost_satang: number;
  sale_satang: number | null; active: boolean; checked_at: string };
type Job = { order_id: string; sku: string; partner_ref: string; provider_order: string | null;
  status: 'queued' | 'processing' | 'review' | 'succeeded' | 'refunded'; gift_enc: string | null; attempts: number; lease: string | null };
type Status = 'processing' | 'review' | 'succeeded' | 'refunded';

class PartnerError extends Error {
  constructor(readonly status: number, readonly code: string) { super('discord_gift_partner_error'); }
}

async function partner(path: string, body?: object) {
  const key = process.env.DISCORD_GIFT_API_KEY;
  if (!key) throw errors.conflict('discord_gift_unconfigured', 'ยังไม่ได้เชื่อมต่อ Discord Gift');
  const response = await fetch(`${origin}${path}`, {
    method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'X-API-Key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok || value?.ok !== true) throw new PartnerError(response.status, String(value?.code ?? 'invalid_response'));
  return value as unknown;
}

function imageUrl(value?: string | null) {
  const url = value && URL.parse(value);
  return url && !url.username && !url.password && ['https://cdn.discordapp.com', 'https://media.discordapp.net'].includes(url.origin)
    ? url.href : null;
}

function giftUrl(value?: string | null) {
  return value && /^https:\/\/discord\.gift\/[A-Za-z0-9_-]{3,128}\/?$/.test(value) ? value : null;
}

export async function syncDiscordGiftCatalog() {
  if (!process.env.DISCORD_GIFT_API_KEY) return 0;
  const products = new Map<string, z.infer<typeof providerProduct>>();
  for (let page = 1; page <= 40; page++) {
    const { items, total } = z.object({ items: z.array(providerProduct), total: z.number().optional() })
      .parse(await partner(`/partner/products?page=${page}&limit=250`));
    if (items.length === 0) break;
    for (const item of items) if (item.productType !== 9999) products.set(item.skuId, item);
    if (items.length < 250 || (total !== undefined && page * 250 >= total)) break;
    if (page === 40) throw errors.conflict('discord_gift_catalog_too_large', 'ตรวจแคตตาล็อก Discord Gift ไม่ครบ');
  }
  const checkedAt = new Date().toISOString();
  for (let offset = 0; offset < products.size; offset += 250) {
    const rows = [...products.values()].slice(offset, offset + 250).map(item => ({
      sku: item.skuId, name: (item.nameTh?.trim() || item.nameEn?.trim() || item.skuId).slice(0,120),
      image_url: imageUrl(item.previewUrl), reference_satang: item.discordPriceThb ? Math.round(item.discordPriceThb * 100) : null,
      cost_satang: Math.round(item.resellerPriceThb * 100), checked_at: checkedAt,
    }));
    // update เฉพาะข้อมูลจากผู้ให้บริการ คงราคาขายที่เจ้าของร้านตั้งไว้
    const result = await table().upsert(rows, { onConflict: 'sku', defaultToNull: false });
    if (result.error) throw result.error;
  }
  return products.size;
}

async function settle(job: Job, status: Status, provider: string | null, link: string | null, reason: string | null, lease: string | null) {
  return unwrap(await db().rpc('settle_discord_gift', { p_ref: job.partner_ref, p_status: status, p_provider: provider,
    p_gift: link ? encryptSecret(link, requireEnv('INVENTORY_ENCRYPTION_KEY')) : null, p_reason: reason, p_lease: lease }));
}

async function complete(job: Job, raw: unknown, lease: string | null) {
  const order = providerOrder.parse(raw);
  if (order.partnerRef !== job.partner_ref || (job.provider_order && order.orderNo !== job.provider_order)) return false;
  if (order.skuId && order.skuId !== job.sku) return settle(job, 'review', order.orderNo, null, 'sku_mismatch', lease);
  if (order.status === 'refunded') return settle(job, 'refunded', order.orderNo, null, 'provider_refunded', lease);
  if (order.status === 'partial_completed') return settle(job, 'review', order.orderNo, null, 'unexpected_partial', lease);
  if (order.status !== 'completed') return job.attempts >= 30
    ? settle(job, 'review', order.orderNo, null, 'provider_waiting', lease)
    : settle(job, 'processing', order.orderNo, null, null, lease);
  const link = giftUrl(order.items ? order.items.find(item => item.skuId === job.sku)?.giftUrl : order.giftUrl);
  return link ? settle(job, 'succeeded', order.orderNo, link, null, lease)
    : settle(job, 'review', order.orderNo, null, 'gift_link_missing', lease);
}

export async function workDiscordGifts() {
  if (!process.env.DISCORD_GIFT_API_KEY) return 0;
  const next = unwrap<Job[]>(await db().rpc('claim_discord_gifts'));
  await Promise.all(next.map(async job => {
    try {
      if (job.attempts > 1) {
        try {
          await complete(job, await partner(`/partner/order_status?partner_ref=${encodeURIComponent(job.partner_ref)}`), job.lease);
          return;
        } catch (error) {
          if (!(error instanceof PartnerError && error.status === 404 && !job.provider_order)) throw error;
        }
      }
      await complete(job, await partner('/partner/order', { sku_id: job.sku, qty: 1, partner_ref: job.partner_ref, allow_manual: false }), job.lease);
    } catch (error) {
      const reason = error instanceof PartnerError ? error.code.replace(/[^A-Z0-9_]/gi, '').slice(0,70) : 'provider_connection';
      await settle(job, job.attempts >= 15 ? 'review' : 'processing', job.provider_order, null, reason, job.lease)
        .catch(() => logger.warn('discord_gift.queue_update_failed', { orderId: job.order_id }));
    }
  }));
  return next.length;
}

export async function receiveDiscordGift(request: Request) {
  const secret = process.env.DISCORD_GIFT_WEBHOOK_SECRET;
  const timestamp = request.headers.get('x-discordgift-timestamp') ?? '';
  const signature = request.headers.get('x-discordgift-signature') ?? '';
  if (!secret || secret.length < 16 || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000) return false;
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 65_536) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')}`;
  if (!safeEqual(signature, expected)) return false;
  const data = z.object({ event: z.string(), order: z.unknown() }).parse(JSON.parse(raw));
  if (data.event === 'webhook.test') return true;
  if (!['order.completed','order.partially_refunded','order.refunded'].includes(data.event)) return true;
  const order = providerOrder.parse(data.order);
  const job = unwrap<Job[]>(await jobs().select('*').eq('partner_ref', order.partnerRef).limit(1))[0];
  if (job) await complete(job, order, null);
  return true;
}

export const discordGifts = {
  async list() {
    if (!enabled()) return { enabled: false, products: [] };
    const fresh = new Date(Date.now() - 15 * 60_000).toISOString();
    const rows = unwrap<Catalog[]>(await table().select(fields).eq('active', true).gte('checked_at', fresh).order('name').limit(250));
    return { enabled: true, products: rows.flatMap(({ sku, name, image_url, reference_satang, cost_satang, sale_satang }) =>
      sale_satang !== null && sale_satang >= cost_satang ? [{ sku, name, image_url, reference_satang, sale_satang }] : []) };
  },
  async buy(actor: Actor | null, input: unknown) {
    const user = requireActor(actor);
    const item = buyInput.parse(input);
    const previous = unwrap<{ order_id: string }[]>(await jobs().select('order_id,orders!inner(user_id,idempotency_key)')
      .eq('orders.user_id', user.userId).eq('orders.idempotency_key', item.request_id).limit(1))[0];
    if (previous) return { order_id: previous.order_id };
    if (!enabled() || !user.email) throw errors.conflict('discord_gift_unavailable', 'ยังสั่งซื้อ Discord Gift ไม่ได้');
    await assertOrdersOpen();
    await assertFeature('wallet');
    const { data, error } = await db().rpc('buy_discord_gift', { p_user: user.userId, p_email: user.email,
      p_sku: item.sku, p_price: item.price_satang, p_request: item.request_id });
    if (error) unwrap({ data, error });
    if (typeof data !== 'string') throw errors.conflict('discord_gift_price_changed', 'ราคาหรือสถานะสินค้าเปลี่ยน กรุณาเปิดแคตตาล็อกอีกครั้ง');
    return { order_id: data };
  },
  async order(actor: Actor | null, id: string) {
    const user = requireActor(actor);
    if (!z.uuid().safeParse(id).success) throw errors.notFound('คำสั่งซื้อ');
    const row = unwrap<(Job & { orders: { order_no: string } })[]>(await jobs().select('*,orders!inner(order_no,user_id)')
      .eq('order_id', id).eq('orders.user_id', user.userId).limit(1))[0];
    if (!row) throw errors.notFound('คำสั่งซื้อ');
    return { order_no: row.orders.order_no, status: row.status,
      gift_url: row.status === 'succeeded' && row.gift_enc ? giftUrl(decryptSecret(row.gift_enc, requireEnv('INVENTORY_ENCRYPTION_KEY'))) : null };
  },
  async admin(actor: Actor | null, search = '') {
    requirePermission(actor, 'settings.manage');
    const term = search.trim().slice(0, 100);
    const query = table().select(fields).order('name').limit(80);
    const [catalog, queue, balance] = await Promise.all([
      term ? /^\d+$/.test(term) ? query.eq('sku', term) : query.ilike('name', `%${term.replace(/[\\%_]/g, '\\$&')}%`) : query,
      jobs().select('order_id,sku,status,reason,attempts,created_at').order('created_at', { ascending: false }).limit(40),
      process.env.DISCORD_GIFT_API_KEY ? partner('/partner/balance').then(raw => z.object({ balance: z.number(), workerOnline: z.boolean() }).parse(raw)).catch(() => null) : null,
    ]);
    return { enabled: enabled(), configured: Boolean(process.env.DISCORD_GIFT_API_KEY), balance, queue: unwrap(queue),
      catalog: unwrap<Catalog[]>(catalog).map(row => ({ ...row, suggested_satang: (tierPrices.get((row.reference_satang ?? 0) / 100) ?? 0) * 100 || null })) };
  },
  async save(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const data = priceInput.parse(input);
    const current = unwrap<Catalog[]>(await table().select(fields).eq('sku', data.sku).limit(1))[0];
    if (!current) throw errors.notFound('สินค้า Discord Gift');
    if (data.active && data.sale_satang < current.cost_satang) throw errors.badRequest('ราคาขายต่ำกว่าต้นทุนล่าสุด');
    unwrap(await table().update({ active: data.active, sale_satang: data.sale_satang }).eq('sku', data.sku).select('sku'));
    return { ok: true };
  },
  async recheck(actor: Actor | null, id: string) {
    requirePermission(actor, 'settings.manage');
    if (!z.uuid().safeParse(id).success) throw errors.notFound('คำสั่งซื้อ');
    const job = unwrap<Job[]>(await jobs().select('*').eq('order_id', id).limit(1))[0];
    if (!job) throw errors.notFound('คำสั่งซื้อ');
    if (job.status === 'succeeded' || job.status === 'refunded') return { updated: false };
    try {
      const raw = await partner(`/partner/order_status?partner_ref=${encodeURIComponent(job.partner_ref)}`);
      return { updated: await complete(job, raw, null) };
    } catch (error) {
      if (error instanceof PartnerError && error.status === 404) {
        throw errors.conflict('discord_gift_review', 'ยังไม่พบรายการนี้ที่ผู้ให้บริการ กรุณาตรวจสอบอีกครั้ง');
      }
      throw error;
    }
  },
};
