import { errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { disabledFontTiers } from '../fonts/font-availability';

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
import type { CartFontDeal, CartLine, CartOwner, CartView } from './types/cart.type';

/**
 * บรรทัดอัปเกรดสิทธิ์ฟอนต์: ราคา = ส่วนต่าง (font_upgrade_price ในฐานข้อมูล ← migration 20270110000000)
 * ใบเดิมใช้ไม่ได้แล้ว (ถูกเพิกถอน/อัปเกรดไปแล้ว) → ปิดบรรทัดนั้น (ไม่นับยอด หน้าตะกร้าขึ้นว่าปิดขาย)
 */
async function withFontUpgrades(owner: CartOwner | null, lines: CartLine[]): Promise<CartLine[]> {
  const ids = lines.map((l) => l.font_upgrade_from).filter((id): id is string => Boolean(id));
  if (!ids.length) return lines;
  const userId = owner && 'userId' in owner ? owner.userId : null;
  const { data } = await db().from('font_licenses').select('id, license_no').in('id', ids);
  const numbers = new Map(((data ?? []) as { id: string; license_no: string }[]).map((r) => [r.id, r.license_no]));
  return Promise.all(
    lines.map(async (l) => {
      if (!l.font_upgrade_from) return l;
      const price = userId
        ? await db().rpc('font_upgrade_price', {
            p_license: l.font_upgrade_from,
            p_variant: l.variant.id,
            p_user: userId,
          })
        : null;
      const ok = price && !price.error && typeof price.data === 'number';
      return {
        ...l,
        upgrade_license_no: numbers.get(l.font_upgrade_from) ?? null,
        variant: ok
          ? { ...l.variant, sale_price_satang: price.data as number, original_price_satang: null, clearance: false }
          : { ...l.variant, active: false },
      };
    }),
  );
}

/** โปรร้านฟอนต์ในตะกร้า: เรียกเฉพาะตอนมีฟอนต์ (สินค้าอื่นไม่เกี่ยว) · ผิดพลาด = ไม่แสดงโปร (ยอดจริงคิดใน place_order) */
async function fontDeal(lines: CartLine[]): Promise<CartFontDeal | null> {
  if (!lines.some((l) => l.variant.product.kind === 'font')) return null;
  const { data, error } = await db().rpc('font_deal_discount', {
    p_items: lines.map((l) => ({
      variant_id: l.variant.id,
      quantity: l.quantity,
      ...(l.font_upgrade_from ? { font_upgrade_from: l.font_upgrade_from } : {}),
    })),
  });
  const deal = data as CartFontDeal | null;
  return error || !deal?.discount_satang ? null : deal;
}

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
    const lines = await withFontUpgrades(
      owner,
      raw.map((l) => ({
        ...l,
        variant: applyClearance(l.variant, live, category),
      })),
    );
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
      font_deal: await fontDeal(sellable),
    };
  },

  async add(owner: CartOwner, input: unknown) {
    const data = addCartItem.parse(input);
    const { data: variant } = await db()
      .from('product_variants')
      .select(
        'id, code, active, delivery_mode, delivery_template, provider_sku, provider_requires_server, product:products(kind, requires_uid, status)',
      )
      .eq('id', data.variant_id)
      .maybeSingle();
    const v = variant as {
      code: string;
      active: boolean;
      delivery_mode: string;
      delivery_template: unknown;
      provider_sku: string | null;
      provider_requires_server: boolean;
      product: { kind: string; requires_uid: boolean; status: string };
    } | null;
    if (!v || !v.active || v.product.status !== 'active' ||
        (v.product.kind === 'font' && (await disabledFontTiers()).has(v.code)))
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
    // อัปเกรดสิทธิ์ฟอนต์: ตรวจใบเดิม + ประเภทสิทธิ์ที่สูงกว่า ด้วยฟังก์ชันเดียวกับ place_order (ราคาจริงคิดตอนสั่งซื้อ)
    if (data.upgrade_license_id) {
      if (!('userId' in owner)) throw errors.unauthorized();
      unwrap(
        await db().rpc('font_upgrade_price', {
          p_license: data.upgrade_license_id,
          p_variant: data.variant_id,
          p_user: owner.userId,
        }),
      );
      const cartId = await cartRepository.findOrCreate(owner);
      await cartRepository.upsertLine(cartId, data.variant_id, 1, '', '', 1, data.upgrade_license_id);
      return this.get(owner);
    }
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
      if (item && !item.variant.active && data.quantity > item.quantity)
        throw errors.conflict('variant_unavailable', 'แพ็กเกจนี้ปิดขายแล้ว');
      if (item?.font_upgrade_from)
        throw errors.badRequest('อัปเกรดใบอนุญาตได้ครั้งละ 1 ใบ');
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
