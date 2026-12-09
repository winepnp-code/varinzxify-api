import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import {
  pageMeta,
  paginationSchema,
  rangeOf,
  unwrap,
} from '../../common/http/http';
import { db } from '../../database/supabase.service';

export interface DashboardStats {
  sales_satang: number;
  orders: number;
  gross_profit_satang: number | null;
  new_members: number;
  pending_slips: number;
  open_claims: number;
  low_stock: number;
}

export const adminService = {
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
    const byDay = new Map<string, number>();
    for (const r of rows) {
      const d = new Date(r.paid_at).toLocaleDateString('sv-SE', {
        timeZone: 'Asia/Bangkok',
      });
      byDay.set(d, (byDay.get(d) ?? 0) + r.amount_satang);
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, sales_satang]) => ({ date, sales_satang }));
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
