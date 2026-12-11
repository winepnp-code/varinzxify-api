import { requirePermission, type Actor } from '../../common/guards/actor.guard';
import { logger } from '../../common/logger/logger';
import { env } from '../../config/env.validation';
import { isLocalSupabase } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';
import { sendTelegram } from '../../shared/notify/telegram';
import { readSetting } from '../settings/read-setting';

/**
 * ตรวจสุขภาพระบบ + แจ้ง Telegram เมื่อมีปัญหา (ROADMAP §8 "ระบบล่ม" · §10 ระยะใกล้ ข้อ 3)
 *   GET /api/v1/health/ready       สาธารณะ: ok/ไม่ ok ต่อรายการ + HTTP 503 เมื่อฐานข้อมูลล่ม → ให้บริการ uptime ภายนอกเช็ก
 *                                   (ถ้า API ดับทั้งตัว API แจ้งเองไม่ได้ ต้องพึ่งตัวเช็กภายนอก ดูหน้า /admin/system)
 *   GET /api/v1/admin/system/status หลังบ้าน (settings.manage): รายละเอียด + ความพร้อมของค่าตั้ง
 *   งาน cron "monitor" ทุก 5 นาที (jobs/index.ts · vercel.json): ส่ง Telegram ตรง ไม่ผ่านคิว outbox
 *     (เพราะคิวอาจเป็นตัวที่เสียอยู่) · ส่งเมื่อสถานะเปลี่ยน + ซ้ำทุก 1 ชม. ระหว่างยังเสีย + แจ้ง "กลับมาปกติ"
 *     สวิตช์ telegram.enabled + on_system (/admin/settings/telegram) · สถานะล่าสุดเก็บใน store_settings key monitor_state (ไม่สาธารณะ)
 */

export type CheckLevel = 'ok' | 'warn' | 'fail';
export interface Check {
  key: string;
  label: string;
  level: CheckLevel;
  detail: string;
}
export interface MonitorState {
  level: CheckLevel;
  /** key ของรายการที่มีปัญหาตอนแจ้งล่าสุด (เปลี่ยน = แจ้งใหม่) */
  issues: string[];
  alerted_at: string | null;
}

const STATE_KEY = 'monitor_state';
const REPEAT_MS = 60 * 60_000; // ยังเสียอยู่ → แจ้งซ้ำทุก 1 ชั่วโมง
const SLOW_DB_MS = 1500;
const STUCK_MINUTES = 10; // งานในคิวเลยเวลาเกินนี้ = cron outbox ไม่ทำงาน

/** รวมระดับ: มี fail = fail · มี warn = warn · นอกนั้น ok */
export const overall = (checks: Check[]): CheckLevel =>
  checks.some((c) => c.level === 'fail')
    ? 'fail'
    : checks.some((c) => c.level === 'warn')
      ? 'warn'
      : 'ok';

/**
 * ตัดสินว่าจะส่ง Telegram ไหม (ฟังก์ชันล้วน ทดสอบได้ใน system-monitor.spec.ts)
 *   ปกติ → ปกติ: ไม่ส่ง · ปกติ → มีปัญหา หรือรายการปัญหาเปลี่ยน: ส่ง
 *   ปัญหาเดิมค้าง: ส่งซ้ำเมื่อครบ 1 ชม. · มีปัญหา → ปกติ: ส่ง "กลับมาปกติ"
 */
export function decideAlert(
  prev: MonitorState | null,
  checks: Check[],
  now: Date,
): { text: string | null; state: MonitorState } {
  const level = overall(checks);
  const bad = checks.filter((c) => c.level !== 'ok');
  const issues = bad.map((c) => c.key).sort();
  const prevLevel = prev?.level ?? 'ok';

  if (level === 'ok') {
    const text = prevLevel !== 'ok' ? '✅ ระบบกลับมาทำงานปกติแล้ว' : null;
    return {
      text,
      state: {
        level,
        issues,
        alerted_at: text ? now.toISOString() : (prev?.alerted_at ?? null),
      },
    };
  }

  const changed =
    prevLevel === 'ok' || issues.join(',') !== (prev?.issues ?? []).join(',');
  const due =
    !prev?.alerted_at ||
    now.getTime() - new Date(prev.alerted_at).getTime() >= REPEAT_MS;
  if (!changed && !due)
    return {
      text: null,
      state: { level, issues, alerted_at: prev!.alerted_at },
    };

  const head = level === 'fail' ? '🚨 ระบบมีปัญหา' : '⚠️ ระบบควรตรวจสอบ';
  const lines = bad.map(
    (c) => `${c.level === 'fail' ? '❌' : '⚠️'} ${c.label}: ${c.detail}`,
  );
  return {
    text: [
      head + (changed ? '' : ' (ยังไม่หาย)'),
      ...lines,
      'ดูรายละเอียด: หลังบ้าน → ระบบ → สถานะระบบ',
    ].join('\n'),
    state: { level, issues, alerted_at: now.toISOString() },
  };
}

/* ---------- รายการตรวจ ---------- */

async function checkDatabase(): Promise<Check> {
  const started = Date.now();
  try {
    const { error } = await db().from('store_settings').select('key').limit(1);
    if (error) throw error;
    const ms = Date.now() - started;
    return {
      key: 'database',
      label: 'ฐานข้อมูล',
      level: ms > SLOW_DB_MS ? 'warn' : 'ok',
      detail: ms > SLOW_DB_MS ? `ตอบช้า ${ms} ms` : `ตอบใน ${ms} ms`,
    };
  } catch {
    return {
      key: 'database',
      label: 'ฐานข้อมูล',
      level: 'fail',
      detail: 'เชื่อมต่อไม่ได้',
    };
  }
}

/** คิวงานเบื้องหลัง (outbox: อีเมลใบเสร็จ Telegram ส่งของ) ค้าง = cron ไม่ทำงาน · ล้มเหลว = ส่งไม่ออก */
async function checkQueue(): Promise<Check> {
  const label = 'คิวงานเบื้องหลัง';
  try {
    const stuckBefore = new Date(
      Date.now() - STUCK_MINUTES * 60_000,
    ).toISOString();
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    const [stuck, failed] = await Promise.all([
      db()
        .from('outbox')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'pending')
        .lt('next_at', stuckBefore),
      db()
        .from('outbox')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'failed')
        .gte('created_at', hourAgo),
    ]);
    if (stuck.error || failed.error) throw stuck.error ?? failed.error;
    if (stuck.count)
      return {
        key: 'queue',
        label,
        level: 'fail',
        detail: `ค้าง ${stuck.count} งานเกิน ${STUCK_MINUTES} นาที (cron อาจไม่ทำงาน)`,
      };
    if (failed.count)
      return {
        key: 'queue',
        label,
        level: 'warn',
        detail: `ส่งไม่สำเร็จ ${failed.count} งานในชั่วโมงที่ผ่านมา`,
      };
    return { key: 'queue', label, level: 'ok', detail: 'ทำงานตามปกติ' };
  } catch {
    return { key: 'queue', label, level: 'fail', detail: 'อ่านคิวไม่ได้' };
  }
}

/** ค่าตั้งที่ต้องมีก่อนเปิดขายจริง (แสดงในหลังบ้านเท่านั้น ไม่ใช้แจ้งเตือน) */
function configChecks(): Check[] {
  const e = env();
  const local = isLocalSupabase();
  return [
    {
      key: 'config_database',
      label: 'ฐานข้อมูลจริง',
      level: local ? 'warn' : 'ok',
      detail: local
        ? 'ยังใช้ฐานข้อมูลจำลองในเครื่อง (PGlite) — ย้ายไป Supabase ก่อนเปิดขาย'
        : 'เชื่อม Supabase แล้ว',
    },
    {
      key: 'config_cron',
      label: 'งานตั้งเวลา (cron)',
      level: e.CRON_SECRET ? 'ok' : 'warn',
      detail: e.CRON_SECRET
        ? 'ตั้ง CRON_SECRET แล้ว'
        : 'ยังไม่ตั้ง CRON_SECRET งานเบื้องหลังจะไม่ทำงานบน Vercel',
    },
    {
      key: 'config_encryption',
      label: 'กุญแจเข้ารหัส',
      level: e.INVENTORY_ENCRYPTION_KEY ? 'ok' : 'fail',
      detail: e.INVENTORY_ENCRYPTION_KEY
        ? 'ตั้งแล้ว'
        : 'ยังไม่ตั้ง INVENTORY_ENCRYPTION_KEY',
    },
    {
      key: 'config_slip',
      label: 'ตรวจสลิปอัตโนมัติ',
      level: e.SLIP_PROVIDER === 'none' ? 'warn' : 'ok',
      detail:
        e.SLIP_PROVIDER === 'none'
          ? 'ปิดอยู่ ทีมงานต้องตรวจสลิปเองทุกใบ'
          : `ใช้ ${e.SLIP_PROVIDER}`,
    },
  ];
}

/** รายการที่ใช้ทั้งหน้าสาธารณะ งาน cron และหลังบ้าน */
export const runtimeChecks = () => Promise.all([checkDatabase(), checkQueue()]);

/* ---------- ทางเข้า ---------- */

/** GET /health/ready — ไม่มีรายละเอียดภายใน มีแค่ชื่อรายการกับ ok/warn/fail · ฐานข้อมูลล่ม = 503 */
export async function readiness() {
  const checks = await runtimeChecks();
  const status = overall(checks);
  return Response.json(
    {
      data: {
        status,
        time: new Date().toISOString(),
        checks: Object.fromEntries(checks.map((c) => [c.key, c.level])),
      },
    },
    {
      status: status === 'fail' ? 503 : 200,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

/** GET /admin/system/status */
export async function systemStatus(actor: Actor | null) {
  requirePermission(actor, 'settings.manage');
  const [runtime, state, telegram] = await Promise.all([
    runtimeChecks(),
    readState(),
    readSetting('telegram'),
  ]);
  return {
    status: overall(runtime),
    checked_at: new Date().toISOString(),
    runtime,
    config: configChecks(),
    last_alert_at: state?.alerted_at ?? null,
    telegram_ready: Boolean(
      telegram.enabled && telegram.chat_id && telegram.on_system,
    ),
  };
}

async function readState(): Promise<MonitorState | null> {
  const { data } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', STATE_KEY)
    .maybeSingle();
  return (data?.value as MonitorState | null) ?? null;
}

/** งาน cron "monitor" (ทุก 5 นาที) */
export async function runMonitor() {
  const checks = await runtimeChecks();
  const database = checks.find((c) => c.key === 'database')!;
  // ฐานข้อมูลล่ม = อ่าน/เขียนสถานะไม่ได้ → ลง log (ดูใน Vercel) + แจ้งด้วยโทเคน env ถ้ามี
  const prev =
    database.level === 'fail' ? null : await readState().catch(() => null);
  const { text, state } = decideAlert(prev, checks, new Date());
  if (text) {
    logger.error('monitor.alert', { level: state.level, issues: state.issues });
    await notify(text, database.level === 'fail').catch((err) =>
      logger.error('monitor.telegram_failed', { err }),
    );
  }
  if (database.level !== 'fail')
    await db()
      .from('store_settings')
      .upsert({ key: STATE_KEY, value: state, is_public: false })
      .then(
        ({ error }) => error && logger.error('monitor.state_failed', { error }),
      );
  return { level: state.level, issues: state.issues, alerted: Boolean(text) };
}

async function notify(text: string, databaseDown: boolean) {
  if (databaseDown) {
    // อ่านค่าตั้ง telegram จากฐานข้อมูลไม่ได้ → ส่งได้เฉพาะเมื่อมี TELEGRAM_BOT_TOKEN + TELEGRAM_ALERT_CHAT_ID ใน env
    const chatId = process.env.TELEGRAM_ALERT_CHAT_ID?.trim();
    if (chatId && env().TELEGRAM_BOT_TOKEN)
      await sendTelegram(text, { chatId, useEnvToken: true });
    return;
  }
  const s = await readSetting('telegram');
  if (!s.enabled || !s.on_system || !s.chat_id) return;
  await sendTelegram(text);
}
