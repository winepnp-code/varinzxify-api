import { z } from 'zod';

import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { fromDbError, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

export const couponPreviewInput = z.object({
  code: z.string().trim().min(1).max(40),
  subtotal_satang: z.number().int().positive(),
});

export const couponService = {
  /** ตรวจคูปองก่อนชำระ (คำนวณจริงอีกครั้งใน place_order) */
  async preview(actor: Actor | null, input: unknown) {
    const { code, subtotal_satang } = couponPreviewInput.parse(input);
    const { data, error } = await db().rpc('evaluate_coupon', {
      p_code: code,
      p_user: actor?.userId ?? null,
      p_subtotal: subtotal_satang,
    });
    if (error) throw fromDbError(error) ?? error;
    const row = (data as { coupon_id: string; discount_satang: number }[])[0];
    return { valid: Boolean(row), discount_satang: row?.discount_satang ?? 0 };
  },

  async mine(actor: Actor | null) {
    const a = requireActor(actor);
    const used = unwrap(
      await db()
        .from('coupon_usages')
        .select('coupon_id')
        .eq('user_id', a.userId),
    ) as { coupon_id: string }[];
    const { data } = await db()
      .from('coupons')
      .select(
        'id, code, description, discount_percent, discount_satang, min_spend_satang, expires_at, vip_only',
      )
      .eq('active', true)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`);
    const usedIds = new Set(used.map((u) => u.coupon_id));
    return ((data ?? []) as { id: string }[]).map((c) => ({
      ...c,
      used: usedIds.has(c.id),
    }));
  },
};
