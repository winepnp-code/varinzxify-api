import { z } from 'zod';

import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { decryptSecret } from '../../shared/security/services/crypto.service';
import { assertFeature, assertOrdersOpen } from '../settings/feature-gate';
import { syncDiscordGiftCatalog } from './discord-gift-catalog';
import { discordGiftEnabled } from './discord-gift-config';
import { giftUrl, type Job, jobs } from './discord-gift-delivery';
import { partnerBalance } from './discord-gift-partner';

/** ฝั่งลูกค้า: ซื้อ และดูสถานะ/ลิงก์ของขวัญ (รายการสินค้าอยู่ที่ discord-gift-catalog.ts) */
// expected_satang = ราคาที่ลูกค้าเห็น ใช้เทียบเท่านั้น (ชื่อ price_* จะถูกบันทึกเป็นการลองแก้ราคา ดู security-log.ts)
const buyInput = z.object({ sku: z.string().regex(/^\d{1,24}$/), expected_satang: z.number().int().positive().max(100_000_000), request_id: z.uuid() });

const closed = (message = 'ยังสั่งซื้อ Discord Gift ไม่ได้') => errors.conflict('discord_gift_unavailable', message);

// เหตุผลที่คืนเงิน (reason ในคิว) → ข้อความให้ลูกค้า
const REFUND_NOTES: Record<string, string> = {
  WORKER_OFFLINE: 'ระบบส่งอัตโนมัติปิดพักชั่วคราว กรุณาลองสั่งใหม่ภายหลัง',
  PRODUCT_NOT_FOUND: 'สินค้าชิ้นนี้เลิกขายแล้ว กรุณาเลือกชิ้นอื่น',
};

/** ก่อนหักเงินลูกค้า: ราคาต้องสดไม่เกิน 10 นาที บอทออนไลน์ และเครดิตตัวแทนพอจ่ายทุน */
async function assertCanDeliver(sku: string) {
  const read = async () => unwrap<{ cost_satang: number; checked_at: string }[]>(await db().from('discord_gift_catalog')
    .select('cost_satang,checked_at').eq('sku', sku).limit(1))[0];
  let product = await read();
  if (!product) throw errors.notFound('สินค้า');
  if (Date.now() - Date.parse(product.checked_at) > 10 * 60_000) {
    await syncDiscordGiftCatalog().catch(() => { throw closed('ตรวจราคาล่าสุดไม่สำเร็จ ยังไม่มีการหักเงิน กรุณาลองใหม่'); });
    product = await read();
  }
  const partner = await partnerBalance().catch(() => { throw closed('ติดต่อระบบส่งของไม่ได้ ยังไม่มีการหักเงิน กรุณาลองใหม่'); });
  if (!partner.workerOnline) throw closed('ระบบส่งอัตโนมัติปิดพักชั่วคราว ยังไม่มีการหักเงิน กรุณาลองใหม่ภายหลัง');
  if (!product || Math.round(partner.balance * 100) < product.cost_satang) {
    logger.warn('discord_gift.partner_credit_low', { sku });
    throw closed('ร้านยังไม่พร้อมส่งสินค้านี้ ยังไม่มีการหักเงิน กรุณาติดต่อร้าน');
  }
}

export const discordGifts = {
  async buy(actor: Actor | null, input: unknown) {
    const user = requireActor(actor);
    const item = buyInput.parse(input);
    const previous = unwrap<{ order_id: string }[]>(await jobs().select('order_id,orders!inner(user_id,idempotency_key)')
      .eq('orders.user_id', user.userId).eq('orders.idempotency_key', item.request_id).limit(1))[0];
    if (previous) return { order_id: previous.order_id };
    if (!(await discordGiftEnabled()) || !user.email) throw closed();
    await assertOrdersOpen();
    await assertFeature('wallet');
    await assertCanDeliver(item.sku);
    const { data, error } = await db().rpc('buy_discord_gift', { p_user: user.userId, p_email: user.email,
      p_sku: item.sku, p_price: item.expected_satang, p_request: item.request_id });
    if (error) unwrap({ data, error });
    if (typeof data !== 'string') throw errors.conflict('discord_gift_price_changed', 'ราคาหรือสถานะสินค้าเปลี่ยน กรุณาเปิดแคตตาล็อกอีกครั้ง');
    return { order_id: data };
  },

  async order(actor: Actor | null, id: string) {
    const user = requireActor(actor);
    if (!z.uuid().safeParse(id).success) throw errors.notFound('คำสั่งซื้อ');
    const row = unwrap<(Job & { orders: { order_no: string }; discord_gift_catalog: { name: string; kind: string; image_url: string | null } | null })[]>(
      await jobs().select('*,orders!inner(order_no,user_id),discord_gift_catalog(name,kind,image_url)')
        .eq('order_id', id).eq('orders.user_id', user.userId).limit(1))[0];
    if (!row) throw errors.notFound('คำสั่งซื้อ');
    return { order_no: row.orders.order_no, status: row.status, product: row.discord_gift_catalog,
      note: row.status === 'refunded' ? REFUND_NOTES[row.reason ?? ''] ?? 'ผู้ให้บริการส่งของไม่สำเร็จ สั่งใหม่ได้หรือติดต่อร้าน' : null,
      gift_url: row.status === 'succeeded' && row.gift_enc ? giftUrl(decryptSecret(row.gift_enc, requireEnv('INVENTORY_ENCRYPTION_KEY'))) : null };
  },
};
