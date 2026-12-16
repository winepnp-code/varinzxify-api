import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import {
  pageMeta,
  paginationSchema,
  rangeOf,
  unwrap,
} from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { dailySeries, mixBy } from './dashboard-math';

export interface DashboardStats {
  sales_satang: number;
  orders: number;
  gross_profit_satang: number | null;
  new_members: number;
  pending_slips: number;
  open_claims: number;
  low_stock: number;
}

/** แถว order_items + ประเภทสินค้า (select ซ้อนอาจได้ object หรือ array) ← salesMix */
type ItemRow = {
  order_id: string;
  quantity: number;
  unit_price_satang: number;
  variant: Many<{ product: Many<{ kind: string }> }>;
};
type Many<T> = T | T[] | null;
const one = <T>(v: Many<T> | undefined): T | null =>
  Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

interface DashboardMoney {
  holders: number;
  balance_satang: number;
  today_satang: number;
  week_satang: number;
  month_satang: number;
  total_satang: number;
}

interface DashboardCounts {
  report_day: string;
  members: number;
  products: number;
  in_stock: number;
}

interface BalanceHolder {
  id: string;
  username: string | null;
  display_name: string | null;
  customer_code: string;
  balance_satang: number;
}

export const adminService = {
  /** ภาพรวมหน้าร้านและกระเป๋าเงิน แยกจากยอดขายที่เลือกช่วงวันได้ */
  async dashboardSummary(actor: Actor | null) {
    const a = requirePermission(actor, 'reports.read');
    const rows = unwrap(
      await db().rpc('admin_dashboard_summary'),
    ) as (DashboardCounts & DashboardMoney)[];
    const { report_day, members, products, in_stock, ...money } = rows[0]!;
    return {
      report_day,
      members,
      products,
      in_stock,
      money: a.permissions.has('reports.financial') ? money : null,
    };
  },

  /** อ่านข้อมูลสมาชิกเฉพาะตอนเปิดรายชื่อ เรียงยอดเท่ากันด้วย id เพื่อให้แบ่งหน้าได้คงที่ */
  async balanceHolders(actor: Actor | null, params: Record<string, unknown>) {
    requirePermission(actor, 'reports.read');
    requirePermission(actor, 'reports.financial');
    requirePermission(actor, 'customers.read');
    const page = paginationSchema.parse(params);
    const { data, error, count } = await db()
      .from('profiles')
      .select('id, username, display_name, customer_code, balance_satang', {
        count: 'exact',
      })
      .gt('balance_satang', 0)
      .order('balance_satang', { ascending: false })
      .order('id')
      .range(...rangeOf(page));
    if (error) throw error;
    return {
      items: (data ?? []) as BalanceHolder[],
      meta: pageMeta(page, count ?? 0),
    };
  },

  async dashboard(actor: Actor | null, day?: string): Promise<DashboardStats> {
    const a = requirePermission(actor, 'reports.read');
    const rows = unwrap(
      await db().rpc('admin_dashboard', day ? { p_day: day } : {}),
    ) as DashboardStats[];
    const stats = rows[0]!;
    // กำไรขั้นต้นเห็นเฉพาะผู้มีสิทธิ์รายงานการเงิน
    return {
      ...stats,
      gross_profit_satang: a.permissions.has('reports.financial')
        ? stats.gross_profit_satang
        : null,
    };
  },

  /** ยอดขาย + จำนวนออเดอร์รายวัน (ครบทุกวัน วันที่ไม่มียอด = 0) → Dashboard กราฟแท่ง/กราฟคลื่น */
  async salesSeries(actor: Actor | null, days = 14) {
    requirePermission(actor, 'reports.read');
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = unwrap(
      await db()
        .from('orders')
        .select('amount_satang, paid_at')
        .gte('paid_at', since)
        .eq('is_test', false)
        .not('paid_at', 'is', null),
    ) as { amount_satang: number; paid_at: string }[];
    return dailySeries(rows, days);
  },

  /**
   * สัดส่วนยอดขาย N วัน (กราฟวงกลม Dashboard) ← GET /admin/sales-mix?days=
   * by_payment = ตามวิธีชำระเงิน · by_kind = ตามประเภทสินค้า (app/game/font/...) · ออเดอร์สมาชิก = membership
   * นับเฉพาะออเดอร์ที่ชำระแล้วและไม่ใช่ออเดอร์ทดสอบ
   */
  async salesMix(actor: Actor | null, days = 30) {
    requirePermission(actor, 'reports.read');
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const orders = unwrap(
      await db()
        .from('orders')
        .select('id, kind, amount_satang, payment_method')
        .gte('paid_at', since)
        .eq('is_test', false)
        .not('paid_at', 'is', null),
    ) as {
      id: string;
      kind: string;
      amount_satang: number;
      payment_method: string;
    }[];
    const by_payment = mixBy(
      orders.map((o) => ({
        key: o.payment_method,
        sales_satang: o.amount_satang,
        order_id: o.id,
      })),
    );
    // ออเดอร์สินค้า: แยกตามประเภทสินค้าของแต่ละรายการ (ยอดก่อนส่วนลด) · ออเดอร์สมาชิก = membership
    const purchase = orders.filter((o) => o.kind !== 'membership');
    const items = purchase.length
      ? (unwrap(
          await db()
            .from('order_items')
            .select(
              'order_id, quantity, unit_price_satang, variant:product_variants(product:products(kind))',
            )
            .in(
              'order_id',
              purchase.map((o) => o.id),
            ),
        ) as unknown as ItemRow[])
      : [];
    const by_kind = mixBy([
      ...items.map((i) => ({
        key: one(one(i.variant)?.product)?.kind ?? 'app',
        sales_satang: i.quantity * i.unit_price_satang,
        order_id: i.order_id,
      })),
      ...orders
        .filter((o) => o.kind === 'membership')
        .map((o) => ({
          key: 'membership',
          sales_satang: o.amount_satang,
          order_id: o.id,
        })),
    ]);
    return { days, by_payment, by_kind };
  },

  async auditLogs(actor: Actor | null, params: Record<string, unknown>) {
    requirePermission(actor, 'audit.read');
    const page = paginationSchema.parse({ pageSize: 50, ...params });
    const { data, error, count } = await db()
      .from('audit_logs')
      .select('id, actor_id, action, table_name, record_id, created_at', {
        count: 'exact',
      })
      .order('created_at', { ascending: false })
      .range(...rangeOf(page));
    if (error) throw error;
    return { items: data ?? [], meta: pageMeta(page, count ?? 0) };
  },

  /** กำหนดบทบาทพนักงาน (Super Admin เท่านั้นที่มี staff.manage) */
  async setRole(
    actor: Actor | null,
    userId: string,
    role: 'admin' | 'staff' | 'customer',
    grant: boolean,
  ) {
    const a = requirePermission(actor, 'staff.manage');
    if (userId === a.userId) throw new Error('ไม่สามารถเปลี่ยนสิทธิ์ของตนเอง');
    if (grant)
      unwrap(
        await db()
          .from('user_roles')
          .upsert({ user_id: userId, role_code: role, granted_by: a.userId })
          .select('user_id'),
      );
    else
      await db()
        .from('user_roles')
        .delete()
        .eq('user_id', userId)
        .eq('role_code', role);
    return { ok: true };
  },
};
