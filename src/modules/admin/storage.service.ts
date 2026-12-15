import { tenantPolicy } from '../rental/tenant';
import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors } from '../../common/http/http';
import { db } from '../../database/supabase.service';

/**
 * พื้นที่เก็บข้อมูลของเว็บ (หลังบ้าน → พื้นที่เก็บข้อมูล · สิทธิ์ settings.manage)
 *   usage            = ไฟล์แยกตามส่วน + ฐานข้อมูล + 10 ตารางใหญ่สุด ← DB storage_usage() (migration 20261225000100)
 *   assertUploadSpace = เรียกก่อนสร้าง URL อัปโหลดรูปของร้าน (operations.service.ts) เต็มแล้ว → 422 storage_full
 *                      สลิปลูกค้าไม่ผ่านตัวนี้ เพื่อให้ร้านยังขายได้แม้พื้นที่เต็ม
 * เพดาน = env SITE_STORAGE_LIMIT_MB ฝั่งเซิร์ฟเวอร์ (ใช้ตอนปล่อยเว็บเช่า: ผู้เช่า 1 ราย = เว็บแยก 1 ชุด ผู้เช่าแก้เองไม่ได้)
 * ถึง 80% → งานค้างใน Dashboard (worklist.service.ts) + Telegram วันละ 1 ครั้ง (สวิตช์ on_storage)
 */
export type StoragePart = 'products' | 'branding' | 'slips' | (string & {});
export interface StorageUsage {
  files: { part: StoragePart; count: number; bytes: number }[];
  database: { bytes: number; tables: { name: string; bytes: number }[] };
  total_bytes: number;
  /** null = ไม่จำกัด (ยังไม่ตั้ง SITE_STORAGE_LIMIT_MB) */
  limit_bytes: number | null;
  remaining_bytes: number | null;
  /** 0–100 (null = ไม่จำกัด) */
  percent: number | null;
}

/** เปอร์เซ็นต์ที่เริ่มเตือน */
export const STORAGE_WARN_PERCENT = 80;
const MB = 1024 * 1024;

/** เพดานพื้นที่ (ไบต์) จาก env — อ่านใหม่ทุกครั้ง (ไม่ cache) ไม่ตั้ง/ค่าผิด = ไม่จำกัด */
export function storageLimitBytes(): number | null {
  const raw = process.env.SITE_STORAGE_LIMIT_MB?.trim();
  if (!raw) return null;
  const mb = z.coerce.number().positive().max(10_000_000).safeParse(raw);
  if (!mb.success) {
    console.warn('[storage] SITE_STORAGE_LIMIT_MB ไม่ใช่ตัวเลข → ไม่จำกัดพื้นที่');
    return null;
  }
  return Math.round(mb.data * MB);
}

/** คำนวณยอดใช้พื้นที่ตอนนี้ (ไม่ตรวจสิทธิ์ — ใช้ภายใน API) */
export async function readStorageUsage(): Promise<StorageUsage> {
  const { data, error } = await db().rpc('storage_usage');
  if (error) throw error;
  const raw = (data ?? {}) as {
    files?: { part: string; count: number; bytes: number | string }[];
    database_bytes?: number | string;
    tables?: { name: string; bytes: number | string }[];
  };
  const files = (raw.files ?? []).map((f) => ({ part: f.part, count: Number(f.count), bytes: Number(f.bytes) }));
  const dbBytes = Number(raw.database_bytes ?? 0);
  const total = files.reduce((s, f) => s + f.bytes, 0) + dbBytes;
  const policy = process.env.RENTAL_TENANT ? await tenantPolicy() : null;
  const limit = policy ? policy.storage_mb * MB : storageLimitBytes();
  return {
    files,
    database: {
      bytes: dbBytes,
      tables: (raw.tables ?? []).map((t) => ({ name: t.name, bytes: Number(t.bytes) })),
    },
    total_bytes: total,
    limit_bytes: limit,
    remaining_bytes: limit === null ? null : Math.max(0, limit - total),
    percent: limit === null ? null : Math.min(100, Math.round((total / limit) * 1000) / 10),
  };
}

const fmtMb = (b: number) => `${(b / MB).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`;

/** แจ้ง Telegram เมื่อใกล้เต็ม วันละไม่เกิน 1 ครั้ง (queue_telegram เช็กสวิตช์ enabled/on_storage เอง) */
async function alertIfNearlyFull(u: StorageUsage) {
  if (u.percent === null || u.percent < STORAGE_WARN_PERCENT || u.limit_bytes === null) return;
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const { count } = await db()
    .from('outbox')
    .select('id', { count: 'exact', head: true })
    .eq('kind', 'telegram')
    .eq('payload->>event', 'storage')
    .gte('created_at', since);
  if (count) return;
  const full = u.percent >= 100;
  await db().rpc('queue_telegram', {
    p_event: 'storage',
    p_text: `💾 ${full ? 'พื้นที่เว็บเต็มแล้ว อัปโหลดรูปใหม่ไม่ได้' : 'พื้นที่เว็บใกล้เต็ม'} · ใช้ไป ${u.percent}% (${fmtMb(u.total_bytes)} จาก ${fmtMb(u.limit_bytes)})`,
  });
}

export const storageService = {
  /** GET /admin/storage */
  async usage(actor: Actor | null): Promise<StorageUsage> {
    requirePermission(actor, 'settings.manage');
    const u = await readStorageUsage();
    await alertIfNearlyFull(u).catch((e) => console.error('[storage] telegram', e));
    return u;
  },
};

/** ใช้ก่อนให้อัปโหลดรูปของร้าน (รูปสินค้า โลโก้ แบนเนอร์) — ไม่มีเพดาน = ผ่านเสมอ */
export async function assertUploadSpace() {
  if (!process.env.RENTAL_TENANT && storageLimitBytes() === null) return;
  const u = await readStorageUsage();
  await alertIfNearlyFull(u).catch((e) => console.error('[storage] telegram', e));
  if (u.remaining_bytes !== null && u.remaining_bytes <= 0)
    throw errors.unprocessable('storage_full', 'พื้นที่เก็บข้อมูลของเว็บเต็มแล้ว ลบรูปที่ไม่ใช้ หรือติดต่อผู้ดูแลเว็บเพื่อเพิ่มพื้นที่');
}
