import { errors } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import {
  applyClearance,
  categoryPrices,
  liveClearance,
} from '../products/clearance';
// เติมเกม: ขายได้ไหม + ตรวจ UID ตามรูปแบบของเกม → modules/game-topup/game-topup.rules.ts
import {
  assertPlayerRef,
  providerSellable,
} from '../game-topup/game-topup.rules';

import { cartRepository } from './cart.repository';
import { addCartItem, updateCartItem } from './dtos/cart.dto';
import type { CartOwner, CartView } from './types/cart.type';

export const cartService = {
  async get(owner: CartOwner | null): Promise<CartView> {
    const cartId = owner ? await cartRepository.find(owner) : null;
    if (!cartId) return { id: null, lines: [], subtotal_satang: 0, count: 0 };
    // ราคาในตะกร้า = ราคาเดียวกับที่ place_order คิดจริง (ลดค้างสต๊อกอัตโนมัติ ← products/clearance.ts)
    // + ส่วนลดหมวด (ใช้ราคาที่ถูกกว่า) เหมือน store_unit_price ในฐานข้อมูล
    const [raw, live, category] = await Promise.all([
      cartRepository.lines(cartId),
      liveClearance(),
      categoryPrices(),
    ]);
    const lines = raw.map((l) => ({
      ...l,
      variant: applyClearance(l.variant, live, category),
    }));
    const sellable = lines.filter(
      (l) => l.variant.active && l.variant.product.status === 'active',
    );
    return {
      id: cartId,
      lines,
      subtotal_satang: sellable.reduce(
        (sum, l) => sum + l.variant.sale_price_satang * l.quantity,
        0,
      ),
      count: sellable.reduce((sum, l) => sum + l.quantity, 0),
    };
  },

  async add(owner: CartOwner, input: unknown) {
    const data = addCartItem.parse(input);
    const { data: variant } = await db()
      .from('product_variants')
      .select(
        'id, active, delivery_mode, delivery_template, provider_sku, provider_requires_server, product:products(requires_uid, status)',
      )
      .eq('id', data.variant_id)
      .maybeSingle();
    const v = variant as {
      active: boolean;
      delivery_mode: string;
      delivery_template: unknown;
      provider_sku: string | null;
      provider_requires_server: boolean;
      product: { requires_uid: boolean; status: string };
    } | null;
    if (!v || !v.active || v.product.status !== 'active')
      throw errors.conflict('variant_unavailable', 'แพ็กเกจนี้ปิดขายแล้ว');
    const game = v.delivery_mode === 'provider';
    if ((game || v.delivery_template) && !('userId' in owner))
      throw errors.unauthorized();
    if (game && !(await providerSellable(v.provider_sku)))
      throw errors.unprocessable(
        'provider_unavailable',
        'แพ็กเกจเติมเกมยังไม่เปิดใช้งาน',
      );
    if (game && data.quantity !== 1)
      throw errors.badRequest('รายการเติมเกมสั่งได้ 1 หน่วยต่อ UID และเซิร์ฟเวอร์');
    if (game && v.provider_requires_server && !data.player_server)
      throw errors.badRequest('กรุณากรอกเซิร์ฟเวอร์ผู้เล่น');
    if ((game || v.product.requires_uid) && !data.player_uid)
      throw errors.unprocessable('player_uid_required', 'กรุณากรอก UID ผู้เล่น');
    if (game)
      await assertPlayerRef(
        v.provider_sku,
        data.player_uid,
        data.player_server,
      );
    const cartId = await cartRepository.findOrCreate(owner);
    await cartRepository.upsertLine(
      cartId,
      data.variant_id,
      data.quantity,
      data.player_uid ?? '',
      game ? (data.player_server ?? '') : '',
      game ? 1 : 10,
    );
    return this.get(owner);
  },

  async update(owner: CartOwner, input: unknown) {
    const data = updateCartItem.parse(input);
    const cartId = await cartRepository.find(owner);
    if (!cartId) throw errors.notFound('ตะกร้า');
    if (data.quantity > 1) {
      const item = (await cartRepository.lines(cartId)).find(
        (line) => line.id === data.item_id,
      );
      if (item?.variant.delivery_mode === 'provider')
        throw errors.badRequest('รายการเติมเกมสั่งได้ 1 หน่วยต่อ UID และเซิร์ฟเวอร์');
    }
    await cartRepository.setQuantity(cartId, data.item_id, data.quantity);
    return this.get(owner);
  },

  async clear(owner: CartOwner) {
    const cartId = await cartRepository.find(owner);
    if (cartId) await cartRepository.clear(cartId);
  },

  merge: (anonToken: string, userId: string) =>
    cartRepository.merge(anonToken, userId),
};
