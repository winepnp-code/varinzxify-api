/**
 * รายงานกำไร/ต้นทุนเติมเกม · เติมเงินมือถือ · บัตร รายวัน (เวลาไทย)
 *   GET /api/v1/admin/game-topup/report?days=30  (สิทธิ์ reports.financial เพราะเห็นทุน)
 *   คำนวณในฐานข้อมูล: game_topup_report() ← migration 20270103000000_game_topup_phase2.sql
 *   หน้าเว็บ: การ์ด "กำไรเติมเกม" ใน /admin/game-topup (varinzxify-client/src/components/features/admin/game-topup-report.tsx)
 */
import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

export type TopupKind = 'game' | 'mobile' | 'card' | 'bill';

type Sums = {
  succeeded: number;
  refunded: number;
  pending: number;
  revenue_satang: number;
  cost_satang: number;
  refunded_satang: number;
  profit_satang: number;
};

export type TopupReportDay = Sums & { day: string; kind: TopupKind };

const empty = (): Sums => ({
  succeeded: 0,
  refunded: 0,
  pending: 0,
  revenue_satang: 0,
  cost_satang: 0,
  refunded_satang: 0,
  profit_satang: 0,
});

/** บวกยอดแถวเข้า total (ใช้ทั้งรวมทุกชนิด และแยกชนิด) */
function add(total: Sums, r: Sums) {
  total.succeeded += r.succeeded;
  total.refunded += r.refunded;
  total.pending += r.pending;
  total.revenue_satang += r.revenue_satang;
  total.cost_satang += r.cost_satang;
  total.refunded_satang += r.refunded_satang;
  total.profit_satang += r.profit_satang;
}

/** วันที่ตามเวลาไทย (YYYY-MM-DD) ของเวลานี้ */
const thaiDate = (d: Date) => new Date(d.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

export async function gameTopupReport(actor: Actor | null, daysInput?: string) {
  requirePermission(actor, 'reports.financial');
  // จำนวนวันย้อนหลัง 1–90 (รวมวันนี้) ค่าเริ่มต้น 30
  const days = Math.min(90, Math.max(1, Math.trunc(Number(daysInput) || 30)));
  const today = thaiDate(new Date());
  const fromDay = thaiDate(new Date(Date.parse(`${today}T00:00:00Z`) - (days - 1) * 86_400_000));
  const from = `${fromDay}T00:00:00+07:00`;
  const to = new Date(Date.parse(`${today}T00:00:00+07:00`) + 86_400_000).toISOString();

  const raw = unwrap(await db().rpc('game_topup_report', { p_from: from, p_to: to })) as Record<string, unknown>[];
  const rows: TopupReportDay[] = (raw ?? []).map((r) => {
    const revenue = Number(r.revenue_satang ?? 0);
    const cost = Number(r.cost_satang ?? 0);
    return {
      day: String(r.day).slice(0, 10),
      kind: (r.kind as TopupKind) ?? 'game',
      succeeded: Number(r.succeeded ?? 0),
      refunded: Number(r.refunded ?? 0),
      pending: Number(r.pending ?? 0),
      revenue_satang: revenue,
      cost_satang: cost,
      refunded_satang: Number(r.refunded_satang ?? 0),
      profit_satang: revenue - cost,
    };
  });

  const totals = empty();
  const byKind: Record<TopupKind, Sums> = { game: empty(), mobile: empty(), card: empty(), bill: empty() };
  for (const r of rows) {
    add(totals, r);
    if (byKind[r.kind]) add(byKind[r.kind], r);
  }
  return { days, from: fromDay, to: today, totals, by_kind: byKind, rows };
}
