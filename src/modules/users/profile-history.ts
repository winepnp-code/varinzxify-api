import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';

/**
 * บันทึกประวัติการแก้ไขข้อมูลบัญชี → ตาราง profile_history (migration 20261230000000_profile_v2.sql)
 * เรียกจาก: user.service.ts (ลูกค้าแก้เอง) · member.service.ts (แอดมินแก้)
 * หน้าที่แสดง: หน้าบัญชี → ความปลอดภัย · หลังบ้าน → สมาชิก → ประวัติการแก้ไข
 */
export type HistorySource = 'self' | 'admin' | 'system';

type Row = Record<string, unknown>;

const text = (v: unknown) =>
  v === null || v === undefined || v === '' ? null : String(v);

/** เทียบค่าเก่า/ใหม่ → คืนเฉพาะช่องที่เปลี่ยนจริง */
export function diffProfile(before: Row, after: Row) {
  return Object.keys(after)
    .filter((k) => text(before[k]) !== text(after[k]))
    .map((k) => ({
      field: k,
      old_value: text(before[k]),
      new_value: text(after[k]),
    }));
}

export async function logProfileChanges(
  userId: string,
  actorId: string | null,
  source: HistorySource,
  changes: { field: string; old_value: string | null; new_value: string | null }[],
) {
  if (!changes.length) return;
  const { error } = await db()
    .from('profile_history')
    .insert(
      changes.map((c) => ({ ...c, user_id: userId, actor_id: actorId, source })),
    );
  // บันทึกประวัติไม่ได้ไม่ควรทำให้การแก้ไขล้ม แต่ต้องเห็นใน log
  if (error) logger.warn('profile_history.insert_failed', { userId, err: error });
}

/** เหตุการณ์ที่ไม่เก็บค่า เช่น เปลี่ยนรหัสผ่าน */
export function logProfileEvent(
  userId: string,
  actorId: string | null,
  source: HistorySource,
  field: string,
  newValue: string | null = null,
) {
  return logProfileChanges(userId, actorId, source, [
    { field, old_value: null, new_value: newValue },
  ]);
}

/** ประวัติล่าสุดของบัญชีหนึ่ง (+ ชื่อคนแก้) */
export async function listProfileHistory(userId: string, limit = 20) {
  const { data, error } = await db()
    .from('profile_history')
    .select(
      'id, field, old_value, new_value, source, created_at, actor:profiles!profile_history_actor_id_fkey(display_name, customer_code)',
    )
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as unknown as {
    id: number;
    field: string;
    old_value: string | null;
    new_value: string | null;
    source: HistorySource;
    created_at: string;
    actor: { display_name: string | null; customer_code: string } | null;
  }[];
}
