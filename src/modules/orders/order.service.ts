import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import { errors, pageMeta, paginationSchema } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { cartService } from '../cart/cart.service';
import type { CartOwner } from '../cart/types/cart.type';
import { pollFeelFreePay } from '../payments/feelfreepay.service';
import { paymentService } from '../payments/payment.service';
import { assertFeature, assertOrdersOpen } from '../settings/feature-gate';

import { adminOrderQuery, checkoutInput, orderLookup } from './dtos/order.dto';
import { orderPermissions } from './order.permissions';
import { orderRepository } from './order.repository';
import { providerFlag } from '../game-topup/game-topup.rules';
import type { CheckoutResult, OrderView } from './types/order.type';

const HOLD_MINUTES = 15;

function strip<T extends { user_id?: unknown }>(row: T): Omit<T, 'user_id'> {
  const { user_id: _u, ...rest } = row;
  return rest;
}

/** provider_sku ของแพ็กเกจเติมเกมในตะกร้า → ธงที่ส่งเข้า place_order */
async function gameFlags(variantIds: string[]) {
  const { data } = await db()
    .from('product_variants')
    .select('id, provider_sku')
    .in('id', variantIds)
    .eq('delivery_mode', 'provider');
  const out = new Map<
    string,
    { provider_live?: boolean; provider_test?: boolean }
  >();
  for (const v of (data ?? []) as { id: string; provider_sku: string | null }[])
    out.set(v.id, await providerFlag(v.provider_sku));
  return out;
}

export const orderService = {
  /** ตะกร้า → คำสั่งซื้อ (ราคา/ส่วนลด/จองสต๊อกในฐานข้อมูล transaction เดียว) → เริ่มชำระเงิน */
  async checkout(
    actor: Actor | null,
    owner: CartOwner,
    input: unknown,
    ip: string,
  ): Promise<CheckoutResult> {
    const limit = await rateLimit('checkout', actor?.userId ?? ip);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);

    const data = checkoutInput.parse(input);
    await assertOrdersOpen();
    if (data.payment_method === 'wallet') await assertFeature('wallet');
    if (data.coupon_code) await assertFeature('coupons');
    const cart = await cartService.get(owner);
    if (!cart.lines.length)
      throw errors.unprocessable('cart_empty', 'ตะกร้าว่าง');
    // สิทธิ์กลางอาจปิดหลังใส่ตะกร้า แม้แพ็กเกจรายฟอนต์ยังเปิดอยู่
    if (cart.lines.some((line) => line.variant.product.kind === 'font' && !line.variant.active))
      throw errors.conflict('variant_unavailable', 'มีแพ็กเกจฟอนต์ที่ปิดขายแล้วในตะกร้า');

    // แพ็กเกจเติมเกม: บอก place_order ว่าขายจริง (provider_live) หรือทดสอบ (provider_test)
    const flags = await gameFlags(cart.lines.map((l) => l.variant.id));
    const orderId = await orderRepository.placeOrder({
      userId: actor?.userId ?? null,
      email: data.email,
      items: cart.lines.map((l) => ({
        variant_id: l.variant.id,
        quantity: l.quantity,
        ...(l.player_uid ? { player_uid: l.player_uid } : {}),
        ...(l.player_server ? { player_server: l.player_server } : {}),
        ...(l.font_upgrade_from ? { font_upgrade_from: l.font_upgrade_from } : {}), // อัปเกรดสิทธิ์ฟอนต์
        ...(flags.get(l.variant.id) ?? {}),
      })),
      paymentMethod: data.payment_method,
      couponCode: data.coupon_code,
      idempotencyKey: data.idempotency_key,
      holdMinutes: data.payment_method === 'bank_transfer' ? 60 : HOLD_MINUTES,
    });

    const order = await orderRepository.byId(orderId);
    if (!order) throw errors.notFound('คำสั่งซื้อ');
    if (order.status !== 'pending' && data.payment_method === 'wallet')
      throw errors.conflict('order_closed', 'คำสั่งซื้อนี้ปิดแล้ว กรุณาลองใหม่');
    const next = await paymentService.start(order).catch(async (err) => {
      // จ่ายด้วยยอดเงินไม่ผ่าน (เช่นยอดไม่พอ): ยกเลิกคำสั่งซื้อ คืนสต๊อก ตะกร้ายังอยู่ให้เลือกช่องทางอื่น
      if (data.payment_method === 'wallet')
        await db().rpc('release_order_stock', {
          p_order: order.id,
          p_status: 'cancelled',
        });
      throw err;
    });
    await cartService.clear(owner);
    return {
      order_id: order.id,
      order_no: order.order_no,
      amount_satang: order.amount_satang,
      next,
    };
  },

  /** หน้า /payment ใช้ order id (UUID สุ่ม เดาไม่ได้) เป็นสิทธิ์เข้าถึงชั่วคราว — คืนเฉพาะข้อมูลที่จำเป็นต่อการจ่าย */
  async paymentStatus(orderId: string) {
    let order = await orderRepository.byId(orderId);
    if (!order) throw errors.notFound('คำสั่งซื้อ');
    if (order.status === 'pending' && order.payment_method === 'promptpay') {
      const changed = await pollFeelFreePay(orderId).catch(() => false);
      if (changed) order = (await orderRepository.byId(orderId)) ?? order;
    }
    return {
      order_no: order.order_no,
      status: order.status,
      amount_satang: order.amount_satang,
      reserved_until: order.reserved_until,
      payment: order.payments.at(-1) ?? null,
    };
  },

  async getForActor(actor: Actor | null, orderId: string): Promise<OrderView> {
    const order = await orderRepository.byId(orderId);
    if (!order || !orderPermissions.canView(actor, order))
      throw errors.notFound('คำสั่งซื้อ');
    return strip(order);
  },

  /** ผู้ซื้อแบบไม่สมัครสมาชิกตรวจสถานะด้วยเลขคำสั่งซื้อ + อีเมล */
  async lookup(input: unknown, ip: string) {
    const limit = await rateLimit('auth', `lookup:${ip}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const { order_no, email } = orderLookup.parse(input);
    const order = await orderRepository.byNoAndEmail(order_no, email);
    if (!order || order.items.some((item) => item.requires_delivery_login))
      throw errors.notFound('คำสั่งซื้อ');
    return strip(order);
  },

  async listMine(actor: Actor | null, params: Record<string, unknown>) {
    const a = requireActor(actor);
    const page = paginationSchema.parse({ pageSize: 10, ...params });
    // ?kind=app|game|font → แท็บประวัติสั่งซื้อในหน้าบัญชี (ค่าอื่นไม่กรอง)
    const kind = (['app', 'game', 'font'] as const).find(
      (k) => k === params.kind,
    );
    const { items, total } = await orderRepository.listForUser(
      a.userId,
      page,
      kind,
    );
    return { items: items.map(strip), meta: pageMeta(page, total) };
  },

  async listAdmin(actor: Actor | null, params: Record<string, unknown>) {
    requirePermission(actor, 'orders.manage');
    const q = adminOrderQuery.parse(params);
    const { items, total } = await orderRepository.listAdmin(q);
    return { items, meta: pageMeta(q, total) };
  },
};
