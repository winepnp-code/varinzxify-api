/**
 * โควตาการใช้โมเดล AI ของเลขา ต่อบัญชีและต่อร้าน ต่อวัน (เวลาไทย)
 *   นับในฐานข้อมูล: ai_quota_take / ai_quota_release / ai_quota_today ← migration 20270104000000_ai_quota.sql
 *   ใช้ที่: secretary-service.ts chat() ก่อนส่งให้ Gemini/Ollama · adminSettings() แสดงยอดใช้วันนี้
 *   ครบโควตา = ตอบจากคู่มือร้านแทน (ไม่ error) · ไม่เก็บข้อความสนทนา
 */
import { tenantPolicy } from '../rental/tenant';
import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

export type QuotaResult = 'ok' | 'user' | 'store';

/** ขอใช้ 1 ครั้ง (นับทันทีถ้าได้) */
export async function takeAiQuota(userId: string, userLimit: number, storeLimit: number) {
  const policy = process.env.RENTAL_TENANT ? await tenantPolicy() : null;
  if (policy) storeLimit = Math.min(storeLimit, policy.ai_daily);
  const r = unwrap(
    await db().rpc('ai_quota_take', { p_user: userId, p_user_limit: userLimit, p_store_limit: storeLimit }),
  ) as QuotaResult;
  return r;
}

/** คืน 1 ครั้ง เมื่อโมเดลตอบไม่ได้ */
export async function releaseAiQuota(userId: string) {
  await db().rpc('ai_quota_release', { p_user: userId });
}

/** ยอดใช้วันนี้ { mine: ของบัญชีนี้, store: ทั้งร้าน } */
export async function aiUsageToday(userId: string) {
  const rows = unwrap(await db().rpc('ai_quota_today', { p_user: userId })) as { mine: number; store: number }[];
  const row = rows?.[0];
  return { mine: Number(row?.mine ?? 0), store: Number(row?.store ?? 0) };
}
