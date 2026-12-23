import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { sha256 } from '../../shared/security/services/crypto.service';
import { disabledFontTiers } from '../fonts/font-availability';

import type { CartLine, CartOwner } from './types/cart.type';

const ownerFilter = (owner: CartOwner) =>
  'userId' in owner
    ? (['user_id', owner.userId] as const)
    : (['anon_token_hash', sha256(owner.anonToken)] as const);

export const cartRepository = {
  async find(owner: CartOwner): Promise<string | null> {
    const [col, val] = ownerFilter(owner);
    const { data, error } = await db()
      .from('carts')
      .select('id')
      .eq(col, val)
      .maybeSingle();
    if (error) throw error;
    return (data as { id: string } | null)?.id ?? null;
  },

  async findOrCreate(owner: CartOwner): Promise<string> {
    const existing = await this.find(owner);
    if (existing) return existing;
    const [col, val] = ownerFilter(owner);
    const row = unwrap(
      await db()
        .from('carts')
        .upsert({ [col]: val } as { user_id: string }, { onConflict: col })
        .select('id')
        .single(),
    ) as { id: string };
    return row.id;
  },

  async lines(cartId: string): Promise<CartLine[]> {
    const rows = unwrap(
      await db()
        .from('cart_items')
        .select(
          `id, quantity, player_uid, player_server, font_upgrade_from,
          variant:product_variants(id, code, name, sale_price_satang, original_price_satang, duration_days, active, delivery_mode,
            product:products(slug, name, kind, requires_uid, status, images:product_images(storage_path, sort)))`,
        )
        .eq('cart_id', cartId)
        .order('added_at'),
    );
    // ยังเก็บบรรทัดเดิมให้ลูกค้าเอาออกได้ แต่ไม่นับยอดหากร้านเพิ่งปิดประเภทสิทธิ์
    const lines = rows as unknown as (CartLine & { variant: { code: string } })[];
    const disabled = lines.some((line) => line.variant.product.kind === 'font') ? await disabledFontTiers() : null;
    return lines.map(({ variant: { code, ...variant }, ...line }) => {
      if (variant.product.kind === 'font' && disabled?.has(code)) variant.active = false;
      return { ...line, variant };
    });
  },

  async upsertLine(
    cartId: string,
    variantId: string,
    quantity: number,
    playerUid: string,
    playerServer = '',
    maximum = 10,
    fontUpgradeFrom: string | null = null, // อัปเกรดสิทธิ์ฟอนต์: ใบเดิม (คนละบรรทัดกับการซื้อปกติ)
  ) {
    const found = db()
      .from('cart_items')
      .select('id, quantity')
      .eq('cart_id', cartId)
      .eq('variant_id', variantId)
      .eq('player_uid', playerUid)
      .eq('player_server', playerServer);
    const { data } = await (fontUpgradeFrom
      ? found.eq('font_upgrade_from', fontUpgradeFrom)
      : found.is('font_upgrade_from', null)
    ).maybeSingle();
    const current = data as { id: string; quantity: number } | null;
    if (current) {
      unwrap(
        await db()
          .from('cart_items')
          .update({ quantity: Math.min(maximum, current.quantity + quantity) })
          .eq('id', current.id)
          .select('id')
          .single(),
      );
    } else {
      unwrap(
        await db()
          .from('cart_items')
          .insert({
            cart_id: cartId,
            variant_id: variantId,
            quantity,
            player_uid: playerUid,
            player_server: playerServer,
            font_upgrade_from: fontUpgradeFrom,
          })
          .select('id')
          .single(),
      );
    }
    await db()
      .from('carts')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', cartId);
  },

  async setQuantity(cartId: string, itemId: string, quantity: number) {
    const q = db().from('cart_items');
    const res =
      quantity === 0
        ? await q.delete().eq('id', itemId).eq('cart_id', cartId)
        : await q.update({ quantity }).eq('id', itemId).eq('cart_id', cartId);
    if (res.error) throw res.error;
  },

  async clear(cartId: string) {
    const { error } = await db()
      .from('cart_items')
      .delete()
      .eq('cart_id', cartId);
    if (error) throw error;
  },

  /** ย้ายตะกร้าผู้เยี่ยมชมเข้าบัญชีหลังล็อกอิน */
  async merge(anonToken: string, userId: string) {
    const from = await this.find({ anonToken });
    if (!from) return;
    const to = await this.findOrCreate({ userId });
    for (const line of await this.lines(from)) {
      await this.upsertLine(
        to,
        line.variant.id,
        line.quantity,
        line.player_uid,
        line.player_server,
        line.variant.delivery_mode === 'provider' ? 1 : 10,
      );
    }
    await db().from('carts').delete().eq('id', from);
  },
};
