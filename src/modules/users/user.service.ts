import { z } from 'zod';

import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import {
  pageMeta,
  paginationSchema,
  rangeOf,
  unwrap,
} from '../../common/http/http';
import { db } from '../../database/supabase.service';

export const profileUpdate = z.object({
  display_name: z.string().trim().min(1).max(60),
  phone: z
    .string()
    .trim()
    .regex(/^0\d{8,9}$/, 'เบอร์โทรไม่ถูกต้อง')
    .nullish(),
  marketing_consent: z.boolean().default(false),
});

const PAID = ['paid', 'processing', 'delivered'];

/** ยอดซื้อที่ชำระแล้วต่อคน (เฉพาะคนในหน้านั้น) */
export async function spentByUser(ids: string[]) {
  const out = new Map<string, { total: number; count: number }>();
  if (!ids.length) return out;
  const { data, error } = await db()
    .from('orders')
    .select('user_id, amount_satang')
    .in('user_id', ids)
    .in('status', PAID);
  if (error) throw error;
  for (const o of (data ?? []) as {
    user_id: string;
    amount_satang: number;
  }[]) {
    const cur = out.get(o.user_id) ?? { total: 0, count: 0 };
    cur.total += Number(o.amount_satang);
    cur.count += 1;
    out.set(o.user_id, cur);
  }
  return out;
}

export const userService = {
  async me(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('profiles')
        .select(
          'id, customer_code, display_name, phone, avatar_path, stars, balance_satang, referral_code, marketing_consent, created_at',
        )
        .eq('id', a.userId)
        .single(),
    );
  },

  async updateMe(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('profiles')
        .update(profileUpdate.parse(input))
        .eq('id', a.userId)
        .select('id')
        .single(),
    );
  },

  /** สินค้าที่ชอบของผู้ใช้ปัจจุบัน */
  async favorites(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('favorites')
        .select('product:products(slug, name)')
        .eq('user_id', a.userId),
    ) as unknown as { product: { slug: string; name: string } | null }[];
  },

  /** แอดมิน: รายชื่อสมาชิก + ยอดเงินคงเหลือ + ยอดซื้อสะสม (ค้นหาด้วยรหัส ชื่อ อีเมล เบอร์) */
  async search(actor: Actor | null, params: Record<string, unknown>) {
    requirePermission(actor, 'customers.read');
    const page = paginationSchema.parse({ pageSize: 25, ...params });
    const q =
      typeof params.q === 'string'
        ? params.q.replace(/[%,()*\\:"']/g, '').slice(0, 60)
        : '';
    let req = db()
      .from('profiles')
      .select(
        'id, customer_code, display_name, email, phone, stars, balance_satang, banned_at, created_at',
        { count: 'exact' },
      )
      .order('created_at', { ascending: false })
      .range(...rangeOf(page));
    if (q)
      req = req.or(
        `customer_code.ilike.%${q}%,display_name.ilike.%${q}%,email.ilike.%${q}%,phone.ilike.%${q}%`,
      );
    if (params.status === 'banned') req = req.not('banned_at', 'is', null);
    if (params.status === 'active') req = req.is('banned_at', null);
    const { data, error, count } = await req;
    if (error) throw error;
    const rows = (data ?? []) as { id: string }[];
    const spent = await spentByUser(rows.map((p) => p.id));
    return {
      items: rows.map((p) => ({
        ...p,
        total_spent_satang: spent.get(p.id)?.total ?? 0,
        order_count: spent.get(p.id)?.count ?? 0,
      })),
      meta: pageMeta(page, count ?? 0),
    };
  },
};
