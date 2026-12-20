import { errors, rangeOf, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import { oneGameDelivery } from './game-delivery';
import type { OrderItemView, OrderView } from './types/order.type';

export const ORDER_VIEW = `id, order_no, kind, email, status, subtotal_satang, discount_satang, amount_satang, payment_method,
  reserved_until, paid_at, delivered_at, created_at, user_id,
  items:order_items(id, quantity, unit_price_satang, player_uid, player_server, bill_amount_satang, delivered_at, delivery_note,
    requires_delivery_login, delivery_mode_snapshot, game_delivery:game_delivery_jobs(status), line_sticker_delivery:line_sticker_deliveries(status),
    variant:product_variants(name, duration_days, warranty_days, lead_days_min, lead_days_max, form_template_id, product:products(slug, name, kind))),
  payments(id, method, status, qr_url, authorize_uri, expires_at)`;

type Row = OrderView & { user_id: string | null };
type GameStatus = NonNullable<OrderItemView['game_delivery']>;
type LineStatus = NonNullable<OrderItemView['line_sticker_delivery']>;
type RawRow = Omit<Row, 'items'> & {
  items: (Omit<OrderItemView, 'game_delivery' | 'line_sticker_delivery'> & {
    game_delivery: GameStatus | GameStatus[] | null;
    line_sticker_delivery: LineStatus | LineStatus[] | null;
  })[];
};

function normalizeOrder(row: RawRow): Row {
  return {
    ...row,
    items: row.items.map((item) => ({
      ...item,
      game_delivery: oneGameDelivery(item.game_delivery),
      line_sticker_delivery: oneGameDelivery(item.line_sticker_delivery),
    })),
  };
}

export const orderRepository = {
  async placeOrder(args: {
    userId: string | null;
    email: string;
    items: {
      variant_id: string;
      quantity: number;
      player_uid?: string;
      player_server?: string;
      provider_test?: boolean;
      provider_live?: boolean; // เติมเกมจริงผ่าน wePAY (modules/game-topup)
      bill_amount_satang?: number; // จ่ายบิล: ยอดบิลที่ลูกค้ากรอก (place_order บวกค่าบริการให้)
      bill_refs?: { ref2?: string; ref3?: string };
      renewal_of?: string;
      font_upgrade_from?: string; // อัปเกรดสิทธิ์ฟอนต์: place_order คิดราคาส่วนต่างเอง
    }[];
    paymentMethod: string;
    couponCode?: string;
    idempotencyKey: string;
    holdMinutes: number;
  }): Promise<string> {
    // แพ็กเกจแอปพรีเมียม (มีแม่แบบฟอร์ม) ขายผ่าน "ซื้อทันที" เท่านั้น — เส้นทางตะกร้านี้จองสต๊อก 15 นาที (modules/premium)
    const { data: premium } = await db()
      .from('product_variants')
      .select('id')
      .in('id', args.items.map((i) => i.variant_id))
      .not('form_template_id', 'is', null)
      .limit(1);
    if (premium?.length)
      throw errors.unprocessable(
        'premium_buy_now_only',
        'แพ็กเกจแอปพรีเมียมซื้อได้ด้วยปุ่ม "ซื้อทันที" ที่หน้าสินค้า กรุณานำออกจากตะกร้า',
      );
    return unwrap(
      await db().rpc('place_order', {
        p_user: args.userId,
        p_email: args.email,
        p_items: args.items,
        p_payment_method: args.paymentMethod,
        p_coupon_code: args.couponCode ?? null,
        p_idempotency_key: args.userId ? args.idempotencyKey : null,
        p_hold_minutes: args.holdMinutes,
      }),
    ) as string;
  },

  async byId(id: string): Promise<Row | null> {
    const { data, error } = await db()
      .from('orders')
      .select(ORDER_VIEW)
      .eq('id', id)
      .maybeSingle();
    if (error) throw error;
    return data ? normalizeOrder(data as unknown as RawRow) : null;
  },

  async byNoAndEmail(orderNo: string, email: string): Promise<Row | null> {
    const { data, error } = await db()
      .from('orders')
      .select(ORDER_VIEW)
      .eq('order_no', orderNo)
      .eq('email', email.toLowerCase())
      .maybeSingle();
    if (error) throw error;
    return data ? normalizeOrder(data as unknown as RawRow) : null;
  },

  async listForUser(
    userId: string,
    page: { page: number; pageSize: number },
    kind?: 'app' | 'game' | 'font',
  ) {
    // กรองตามประเภทสินค้า: หา id ของหน้านั้นจาก order_ids_by_kind (migration 20261230000000) แล้วค่อยดึงรายละเอียด
    if (kind) {
      const [from, to] = rangeOf(page);
      const ids = await db().rpc('order_ids_by_kind', {
        p_user_id: userId,
        p_kind: kind,
        p_limit: to - from + 1,
        p_offset: from,
      });
      if (ids.error) throw ids.error;
      const rows = (ids.data ?? []) as { id: string; total: number }[];
      if (!rows.length) return { items: [], total: 0 };
      const { data, error } = await db()
        .from('orders')
        .select(ORDER_VIEW)
        .eq('user_id', userId)
        .in(
          'id',
          rows.map((r) => r.id),
        )
        .order('created_at', { ascending: false });
      if (error) throw error;
      return {
        items: ((data ?? []) as unknown as RawRow[]).map(normalizeOrder),
        total: Number(rows[0]!.total),
      };
    }
    const { data, error, count } = await db()
      .from('orders')
      .select(ORDER_VIEW, { count: 'exact' })
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(...rangeOf(page));
    if (error) throw error;
    return {
      items: ((data ?? []) as unknown as RawRow[]).map(normalizeOrder),
      total: count ?? 0,
    };
  },

  async listAdmin(q: {
    status?: string;
    q?: string;
    page: number;
    pageSize: number;
  }) {
    let req = db()
      .from('orders')
      .select(
        'id, order_no, email, status, amount_satang, cost_satang, payment_method, created_at, paid_at',
        { count: 'exact' },
      )
      .order('created_at', { ascending: false })
      .range(...rangeOf(q));
    if (q.status) req = req.eq('status', q.status);
    if (q.q)
      req = req.or(
        `order_no.ilike.%${q.q.replace(/[%,()]/g, '')}%,email.ilike.%${q.q.replace(/[%,()]/g, '')}%`,
      );
    const { data, error, count } = await req;
    if (error) throw error;
    return { items: data ?? [], total: count ?? 0 };
  },
};
