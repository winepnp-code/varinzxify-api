import { z } from 'zod';

import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { orderRepository } from '../orders/order.repository';
import { paymentService } from '../payments/payment.service';

export const buyMembershipInput = z.object({
  plan_code: z.string().min(1).max(40),
  payment_method: z.enum(['promptpay', 'truemoney', 'bank_transfer']),
});

export const membershipService = {
  async current(actor: Actor | null) {
    const a = requireActor(actor);
    const { data } = await db()
      .from('user_memberships')
      .select(
        'starts_at, expires_at, plan:membership_plans(code, name, discount_percent, star_multiplier, perks)',
      )
      .eq('user_id', a.userId)
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
      .order('expires_at', { ascending: false, nullsFirst: true })
      .limit(1);
    return (data?.[0] ?? null) as unknown as {
      starts_at: string;
      expires_at: string | null;
      plan: {
        code: string;
        name: string;
        discount_percent: number;
        star_multiplier: number;
        perks: string[];
      };
    } | null;
  },

  /** สมัคร/ต่ออายุ VIP (เฉพาะลูกค้าปลีก ตัวแทนมีราคาส่งอยู่แล้ว) → สร้างคำสั่งซื้อชนิด membership แล้วเริ่มชำระเงิน */
  async purchase(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    if (a.roles.includes('reseller'))
      throw errors.unprocessable(
        'retail_only',
        'สมาชิก VIP สมัครได้เฉพาะลูกค้าปลีก บัญชีตัวแทนใช้ราคาตัวแทนอยู่แล้ว',
      );
    if (!a.email) throw errors.unprocessable('email_required', 'บัญชีนี้ยังไม่มีอีเมล');
    const data = buyMembershipInput.parse(input);
    const orderId = unwrap(
      await db().rpc('place_membership_order', {
        p_user: a.userId,
        p_email: a.email,
        p_plan_code: data.plan_code,
        p_payment_method: data.payment_method,
      }),
    ) as string;
    const order = await orderRepository.byId(orderId);
    if (!order) throw errors.notFound('คำสั่งซื้อ');
    return {
      order_id: order.id,
      order_no: order.order_no,
      next: await paymentService.start(order),
    };
  },
};
