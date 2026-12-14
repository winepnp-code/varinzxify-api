import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { readSetting } from '../settings/read-setting';

/**
 * ลบสลิปและประวัติเก่าอัตโนมัติ (ค่าตั้ง key `retention` ← หลังบ้าน → ตั้งค่าระบบ)
 *   งาน cron `cleanup` วันละครั้ง (src/jobs/index.ts · vercel.json) — ปิดในค่าตั้ง = ข้าม
 *   หลังบ้าน: GET /admin/retention (ดูยอดที่จะลบ + ครั้งล่าสุด) · POST /admin/retention/run (ลบตอนนี้) ← หน้า /admin/storage
 * สลิป: ลบเฉพาะไฟล์ใน bucket payment-slips ผ่าน Storage API แล้วตั้ง file_deleted_at (แถวข้อมูลการชำระเงินอยู่ครบ)
 * ประวัติ: DB retention_logs() ลบ audit_logs / outbox ที่จบแล้ว / แจ้งเตือนที่อ่านแล้ว / ประวัติค้นรหัส / ประวัติดึงราคา
 * ไม่ลบ: คำสั่งซื้อ การชำระเงิน กระเป๋าเงิน ใบกำกับภาษี (migration 20261225000200_retention.sql)
 */
export interface RetentionCounts {
  slips: number;
  audit_logs: number;
  outbox: number;
  notifications: number;
  mail_code_lookups: number;
  price_sync_log: number;
}

/** ลบไฟล์สลิปครั้งละกี่ไฟล์ และสูงสุดกี่ไฟล์ต่อรอบ (กันงานนานเกินเวลา function) */
const SLIP_BATCH = 100;
const SLIP_MAX_PER_RUN = 1000;

const toCounts = (raw: unknown): RetentionCounts => {
  const r = (raw ?? {}) as Record<string, number | string>;
  return {
    slips: Number(r.slips ?? 0),
    audit_logs: Number(r.audit_logs ?? 0),
    outbox: Number(r.outbox ?? 0),
    notifications: Number(r.notifications ?? 0),
    mail_code_lookups: Number(r.mail_code_lookups ?? 0),
    price_sync_log: Number(r.price_sync_log ?? 0),
  };
};

/** ลบไฟล์สลิปที่ถึงเวลา → คืนจำนวนที่ลบได้ */
async function deleteOldSlips(days: number): Promise<number> {
  let deleted = 0;
  while (deleted < SLIP_MAX_PER_RUN) {
    const { data, error } = await db().rpc('retention_slips', { p_days: days, p_limit: SLIP_BATCH });
    if (error) throw error;
    const rows = (data ?? []) as { kind: 'payment' | 'topup'; id: string; path: string }[];
    if (!rows.length) break;
    // ไฟล์ที่ไม่มีอยู่แล้ว Storage ข้ามให้เอง (ไม่ error) → ทำเครื่องหมายได้ทุกแถว
    const removed = await db().storage.from('payment-slips').remove(rows.map((r) => r.path));
    if (removed.error) throw removed.error;
    const now = new Date().toISOString();
    for (const [table, kind] of [
      ['payment_slips', 'payment'],
      ['wallet_topups', 'topup'],
    ] as const) {
      const ids = rows.filter((r) => r.kind === kind).map((r) => r.id);
      if (!ids.length) continue;
      const { error: e } = await db().from(table).update({ file_deleted_at: now }).in('id', ids);
      if (e) throw e;
    }
    deleted += rows.length;
    if (rows.length < SLIP_BATCH) break;
  }
  return deleted;
}

/**
 * ลบตามค่าตั้ง 1 รอบ · force = กดจากหลังบ้าน (ทำแม้ปิดลบอัตโนมัติไว้)
 * บันทึกผลลง audit_logs (action retention.cleanup) ให้หน้าเว็บแสดง "ลบล่าสุดเมื่อ"
 */
export async function runRetention(opts: { force?: boolean; actorId?: string | null } = {}) {
  const s = await readSetting('retention');
  if (!s.enabled && !opts.force) return { skipped: 'disabled' as const };
  const slips = await deleteOldSlips(s.slip_days);
  const { data, error } = await db().rpc('retention_logs', {
    p_audit_days: s.audit_days,
    p_log_days: s.log_days,
    p_slip_days: s.slip_days,
    p_dry_run: false,
  });
  if (error) throw error;
  const counts = { ...toCounts(data), slips };
  await db()
    .from('audit_logs')
    .insert({
      actor_id: opts.actorId ?? null,
      action: 'retention.cleanup',
      table_name: 'retention',
      after: counts,
    })
    .then(({ error: e }) => e && logger.error('retention: audit log', { error: e.message }));
  return counts;
}

export const retentionService = {
  /** ค่าตั้ง + ยอดที่จะลบถ้ารันตอนนี้ + ผลครั้งล่าสุด */
  async status(actor: Actor | null) {
    requirePermission(actor, 'settings.manage');
    const s = await readSetting('retention');
    const [preview, last] = await Promise.all([
      db().rpc('retention_logs', {
        p_audit_days: s.audit_days,
        p_log_days: s.log_days,
        p_slip_days: s.slip_days,
        p_dry_run: true,
      }),
      db()
        .from('audit_logs')
        .select('after, created_at')
        .eq('action', 'retention.cleanup')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    if (preview.error) throw preview.error;
    const lastRow = last.data as { after: unknown; created_at: string } | null;
    return {
      settings: s,
      pending: toCounts(preview.data),
      last: lastRow ? { at: lastRow.created_at, counts: toCounts(lastRow.after) } : null,
    };
  },

  /** ลบตอนนี้ (กดจากหน้าพื้นที่เก็บข้อมูล) */
  async run(actor: Actor | null) {
    const a = requirePermission(actor, 'settings.manage');
    const r = await runRetention({ force: true, actorId: a.userId });
    return r as RetentionCounts;
  },
};
