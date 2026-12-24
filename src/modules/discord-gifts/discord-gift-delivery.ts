import { createHmac } from 'node:crypto';
import { z } from 'zod';

import { unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { encryptSecret, safeEqual } from '../../shared/security/services/crypto.service';
import { discordGiftConfig } from './discord-gift-config';
import { partner, PartnerError } from './discord-gift-partner';

/**
 * คิวส่ง Discord Gift: สั่งกับผู้ให้บริการ → รอลิงก์ → เก็บลิงก์แบบเข้ารหัส หรือคืนเงิน
 *   เงินคืน/ส่งมอบผ่าน settle_discord_gift() ในฐานข้อมูลเท่านั้น (ทำซ้ำได้ ไม่คืนซ้ำ)
 *   ใช้ partner_ref เดิมตลอดอายุออเดอร์ → ผู้ให้บริการไม่ตัดเครดิตซ้ำ
 */
export type Job = { order_id: string; sku: string; partner_ref: string; provider_order: string | null;
  status: 'queued' | 'processing' | 'review' | 'succeeded' | 'refunded'; gift_enc: string | null; reason: string | null;
  attempts: number; lease: string | null; created_at: string };
type Status = 'processing' | 'review' | 'succeeded' | 'refunded';

const providerOrder = z.object({ orderNo: z.string().min(1), partnerRef: z.string(),
  status: z.enum(['queued', 'processing', 'completed', 'partial_completed', 'refunded']),
  giftUrl: z.string().nullish(), skuId: z.string().regex(/^\d{1,24}$/).nullish(),
  items: z.array(z.object({ skuId: z.string(), giftUrl: z.string().nullish() })).optional(),
});

// คำตอบที่คู่มือระบุว่า "ไม่ได้สร้างบิล/ไม่ตัดเครดิต" → คืนเงินลูกค้าได้ทันที (เฉพาะคำสั่งครั้งแรก)
const NOT_CHARGED = new Set(['400:INVALID_SKU_ID', '400:EMPTY_ITEMS', '400:INVALID_QTY', '400:TOO_MANY_ITEMS', '400:NITRO_NOT_SUPPORTED',
  '400:INVALID_PARTNER_REF', '401:MISSING_OR_INVALID_API_KEY', '401:INVALID_API_KEY', '402:INSUFFICIENT_BALANCE',
  '403:IP_NOT_WHITELISTED', '403:API_DISABLED', '403:ACCOUNT_INACTIVE', '404:PRODUCT_NOT_FOUND', '503:WORKER_OFFLINE']);

/** ยังไม่ได้ผลใน 30 นาที → ให้ทีมงานตรวจ (ระบบยังถามผลต่อทุก 10 นาที) */
const waitedTooLong = (job: Job) => Date.now() - Date.parse(job.created_at) >= 30 * 60_000;

export const jobs = () => db().from('discord_gift_jobs');

export function giftUrl(value?: string | null) {
  return value && /^https:\/\/discord\.gift\/[A-Za-z0-9_-]{3,128}\/?$/.test(value) ? value : null;
}

export const orderStatus = (job: Job) => partner(`/partner/order_status?partner_ref=${encodeURIComponent(job.partner_ref)}`);

export async function settle(job: Job, status: Status, provider: string | null, link: string | null, reason: string | null, lease: string | null) {
  return unwrap<boolean>(await db().rpc('settle_discord_gift', { p_ref: job.partner_ref, p_status: status, p_provider: provider,
    p_gift: link ? encryptSecret(link, requireEnv('INVENTORY_ENCRYPTION_KEY')) : null, p_reason: reason, p_lease: lease }));
}

/** แปลผลจากผู้ให้บริการ (คำตอบสั่งซื้อ / ถามสถานะ / webhook) เป็นสถานะของร้าน */
export async function complete(job: Job, raw: unknown, lease: string | null) {
  const order = providerOrder.parse(raw);
  if (order.partnerRef !== job.partner_ref || (job.provider_order && order.orderNo !== job.provider_order)) return false;
  if (order.skuId && order.skuId !== job.sku) return settle(job, 'review', order.orderNo, null, 'sku_mismatch', lease);
  if (order.status === 'refunded') return settle(job, 'refunded', order.orderNo, null, 'provider_refunded', lease);
  if (order.status === 'partial_completed') return settle(job, 'review', order.orderNo, null, 'unexpected_partial', lease);
  if (order.status !== 'completed') return waitedTooLong(job)
    ? settle(job, 'review', order.orderNo, null, 'provider_waiting', lease)
    : settle(job, 'processing', order.orderNo, null, null, lease);
  const link = giftUrl(order.items ? order.items.find(item => item.skuId === job.sku)?.giftUrl : order.giftUrl);
  return link ? settle(job, 'succeeded', order.orderNo, link, null, lease)
    : settle(job, 'review', order.orderNo, null, 'gift_link_missing', lease);
}

async function work(job: Job) {
  try {
    if (job.attempts > 1 || job.status === 'review') {
      try {
        await complete(job, await orderStatus(job), job.lease);
        return;
      } catch (error) {
        // รอตรวจสอบ: ถามผลอย่างเดียว ห้ามสั่งซ้ำ · ยังไม่เคยมีบิล (404) เท่านั้นที่สั่งใหม่ด้วยเลขอ้างอิงเดิม
        if (job.status === 'review') return;
        if (!(error instanceof PartnerError && error.status === 404 && !job.provider_order)) throw error;
      }
    }
    await complete(job, await partner('/partner/order', { sku_id: job.sku, qty: 1, partner_ref: job.partner_ref, allow_manual: false }), job.lease);
  } catch (error) {
    const reason = error instanceof PartnerError ? error.code.replace(/[^A-Z0-9_]/gi, '').slice(0, 70) : 'provider_connection';
    const rejected = error instanceof PartnerError && job.attempts === 1 && NOT_CHARGED.has(`${error.status}:${error.code}`);
    await settle(job, rejected ? 'refunded' : waitedTooLong(job) ? 'review' : 'processing', job.provider_order, null, reason, job.lease)
      .catch(() => logger.warn('discord_gift.queue_update_failed', { orderId: job.order_id }));
  }
}

/** เรียกจาก cron discord-gift-delivery · หลังลูกค้าจ่าย · หน้าสถานะออเดอร์ (app/api/v1/discord-gifts/orders/) */
export async function workDiscordGifts(orderId?: string) {
  if (!(await discordGiftConfig()).apiKey) return 0;
  const next = unwrap<Job[]>(await db().rpc('claim_discord_gifts', { p_order: orderId ?? null }));
  await Promise.all(next.map(work));
  return next.length;
}

/** POST /api/webhooks/discord-gift — ตรวจลายเซ็น HMAC ก่อนเชื่อข้อมูล */
export async function receiveDiscordGift(request: Request) {
  const { webhookSecret: secret } = await discordGiftConfig();
  const timestamp = request.headers.get('x-discordgift-timestamp') ?? '';
  const signature = request.headers.get('x-discordgift-signature') ?? '';
  if (!secret || secret.length < 16 || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000) return false;
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 65_536) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')}`;
  if (!safeEqual(signature, expected)) return false;
  const data = z.object({ event: z.string(), order: z.unknown() }).parse(JSON.parse(raw));
  if (!['order.completed', 'order.partially_refunded', 'order.refunded'].includes(data.event)) return true;
  const order = providerOrder.parse(data.order);
  const [job] = unwrap<Job[]>(await jobs().select('*').eq('partner_ref', order.partnerRef).limit(1));
  if (job) await complete(job, order, null);
  return true;
}
