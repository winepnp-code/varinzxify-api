import { requirePermission, type Actor } from '../../common/guards/actor.guard';
import { logger } from '../../common/logger/logger';
import { env } from '../../config/env.validation';
import { isLocalSupabase } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';
import { categoryService } from '../categories/category.service';
import { registeredWepayIp } from '../game-topup/wepay.credentials';
import { probeOutboundIp, wepayProxyUrl } from '../game-topup/wepay.http';
import { runOutbox } from '../premium/premium.outbox';
import {
  alertDatabaseDown,
  alertDatabaseRecovered,
  deployMessage,
  sendSystemTelegram,
} from './monitor-telegram';
import { settingsService } from '../settings/settings.service';

/**
 * ตรวจสุขภาพระบบและแจ้งผู้ดูแลในเว็บ (ROADMAP §8 "ระบบล่ม")
 *   GET /api/v1/health/ready       สาธารณะ: ok/ไม่ ok ต่อรายการ + HTTP 503 เมื่อฐานข้อมูลล่ม → ให้บริการ uptime ภายนอกเช็ก
 *                                   (ถ้า API ดับทั้งตัว API แจ้งเองไม่ได้ ต้องพึ่งตัวเช็กภายนอก ดูหน้า /admin/system)
 *   GET /api/v1/admin/system/status หลังบ้าน (settings.manage): รายละเอียด + ความพร้อมของค่าตั้ง
 *   งาน cron "monitor" ทุก 5 นาที ตรวจหน้าร้านและช่วยระบายคิวค้าง · เก็บผลใน monitor_state (ไม่สาธารณะ)
 */

export type CheckLevel = 'ok' | 'warn' | 'fail';
export interface Check {
  key: string;
  label: string;
  level: CheckLevel;
  detail: string;
  pending?: number;
}
export interface MonitorState {
  level: CheckLevel;
  /** key ของรายการที่มีปัญหาตอนแจ้งล่าสุด (เปลี่ยน = แจ้งใหม่) */
  issues: string[];
  alerted_at: string | null;
  storefront?: StorefrontSample | null;
  last_recovery_at?: string | null;
  last_recovery_kind?: 'outbox' | 'cache' | null;
  checked_at?: string;
  /** เวอร์ชันที่ deploy ล่าสุดที่เห็น (VERCEL_GIT_COMMIT_SHA) → แจ้ง "อัปเดตระบบ" เมื่อเปลี่ยน */
  version?: string | null;
}

const STATE_KEY = 'monitor_state';
const REPEAT_MS = 60 * 60_000; // ยังเสียอยู่ → แจ้งซ้ำทุก 1 ชั่วโมง
const SLOW_DB_MS = 1500;
const STUCK_MINUTES = 10; // งานในคิวเลยเวลาเกินนี้ = cron outbox ไม่ทำงาน
const RECOVERY_COOLDOWN_MS = 15 * 60_000;
const STOREFRONT_TIMEOUT_MS = 5_000;
const STOREFRONT_SLOW_MS = 1_600;

export interface StorefrontSample {
  level: CheckLevel;
  ms: number;
  http_status: number | null;
  slow_streak: number;
  checked_at: string;
}

/** รวมระดับ: มี fail = fail · มี warn = warn · นอกนั้น ok */
export const overall = (checks: Check[]): CheckLevel =>
  checks.some((c) => c.level === 'fail')
    ? 'fail'
    : checks.some((c) => c.level === 'warn')
      ? 'warn'
      : 'ok';

/**
 * ตัดสินว่าจะแจ้งผู้ดูแลไหม (ทดสอบได้ใน system-monitor.spec.ts)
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
  const proxyRecovered = prev?.issues.includes('wepay_proxy') &&
    checks.some((c) => c.key === 'wepay_proxy' && c.level === 'ok');

  if (level === 'ok') {
    const text = proxyRecovered
      ? '✅ พร็อกซี wePAY กลับมาทำงานแล้ว และ IP ตรงกับที่ลงทะเบียน'
      : prevLevel !== 'ok' ? '✅ ระบบกลับมาทำงานปกติแล้ว' : null;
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
    prevLevel !== level || issues.join(',') !== (prev?.issues ?? []).join(',');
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
      ...(proxyRecovered ? ['✅ พร็อกซี wePAY กลับมาทำงานแล้ว'] : []),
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
    const { error } = await db()
      .from('store_settings')
      .select('key')
      .limit(1)
      .abortSignal(AbortSignal.timeout(3_000));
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
    const timeout = AbortSignal.timeout(3_000);
    const [stuck, failed] = await Promise.all([
      db()
        .from('outbox')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'pending')
        .lt('next_at', stuckBefore)
        .abortSignal(timeout),
      db()
        .from('outbox')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'failed')
        .gte('created_at', hourAgo)
        .abortSignal(timeout),
    ]);
    if (stuck.error || failed.error) throw stuck.error ?? failed.error;
    if (stuck.count)
      return {
        key: 'queue',
        label,
        level: 'fail',
        detail: `ค้าง ${stuck.count} งานเกิน ${STUCK_MINUTES} นาที (cron อาจไม่ทำงาน)`,
        pending: stuck.count,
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

export async function probeStorefront(
  url: URL,
  previous: StorefrontSample | null | undefined,
): Promise<StorefrontSample> {
  const started = performance.now();
  let status: number | null = null;
  try {
    const response = await fetch(new URL('/', url), {
      cache: 'no-store',
      signal: AbortSignal.timeout(STOREFRONT_TIMEOUT_MS),
    });
    status = response.status;
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // ใช้สถานะว่างแทน timeout หรือเครือข่ายขัดข้อง
  }
  const ms = Math.round(performance.now() - started);
  const failed = status === null || status < 200 || status >= 400;
  const slow = !failed && ms > STOREFRONT_SLOW_MS;
  const slowStreak = slow ? Math.min(2, (previous?.slow_streak ?? 0) + 1) : 0;
  return {
    level: failed ? 'fail' : slowStreak >= 2 ? 'warn' : 'ok',
    ms,
    http_status: status,
    slow_streak: slowStreak,
    checked_at: new Date().toISOString(),
  };
}

function storefrontCheck(sample: StorefrontSample): Check {
  return {
    key: 'storefront',
    label: 'หน้าร้าน',
    level: sample.level,
    detail:
      sample.http_status === null
        ? 'หน้าร้านไม่ตอบกลับ'
        : `HTTP ${sample.http_status} · ตอบกลับ ${sample.ms} ms`,
  };
}

/** ตรวจเฉพาะหลังบ้านและ cron ไม่ผูกความพร้อมของเว็บทั้งร้านกับบริการตรวจ IP */
export async function checkWepayProxy() {
  if (!wepayProxyUrl()) return null;
  const [sample, registered] = await Promise.all([
    probeOutboundIp(),
    registeredWepayIp().catch(() => undefined),
  ]);
  const match = sample.current_ip && registered ? sample.current_ip === registered : null;
  let level: CheckLevel = 'ok';
  let detail = 'IP ขาออกตรงกับที่ลงทะเบียนไว้';
  if (!sample.current_ip) {
    level = 'fail';
    detail = 'ตรวจ IP ขาออกไม่ได้ ตรวจพร็อกซี HTTPS และบริการตรวจ IP';
  } else if (match === false) {
    level = 'fail';
    detail = 'IP ขาออกไม่ตรงกับที่ลงทะเบียนไว้กับ wePAY';
  } else if (!registered) {
    level = 'warn';
    detail = registered === undefined ? 'อ่าน IP ที่ลงทะเบียนไม่ได้' : 'ยังไม่ได้ตั้ง IP ที่ลงทะเบียนกับ wePAY';
  }
  return {
    key: 'wepay_proxy', label: 'พร็อกซี wePAY', level, detail,
    ...sample, server_ip: registered ?? null, ip_match: match,
  };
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
      key: 'config_redis',
      label: 'Redis จำกัดความถี่',
      level: e.REDIS_URL ? 'ok' : local ? 'warn' : 'fail',
      detail: e.REDIS_URL
        ? 'ตั้ง Redis แล้ว'
        : local
          ? 'ยังไม่ตั้ง Redis — local/test จะปล่อยผ่าน rate limit'
          : 'ยังไม่ตั้ง REDIS_URL — การเข้าสู่ระบบจะถูกหยุดเพื่อป้องกัน brute-force',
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
  const [checks, state, proxy] = await Promise.all([
    runtimeChecks(),
    readState().catch(() => null),
    checkWepayProxy(),
  ]);
  const runtime = state?.storefront
    ? [...checks, storefrontCheck(state.storefront)]
    : checks;
  return {
    status: overall(proxy ? [...runtime, proxy] : runtime),
    wepay_proxy: proxy,
    checked_at: new Date().toISOString(),
    runtime,
    config: configChecks(),
    last_alert_at: state?.alerted_at ?? null,
    storefront: state?.storefront ?? null,
    last_recovery_at: state?.last_recovery_at ?? null,
    last_recovery_kind: state?.last_recovery_kind ?? null,
  };
}

async function readState(): Promise<MonitorState | null> {
  const { data, error } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', STATE_KEY)
    .abortSignal(AbortSignal.timeout(3_000))
    .maybeSingle();
  if (error) throw error;
  return (data?.value as MonitorState | null) ?? null;
}

/** งาน cron "monitor" (ทุก 5 นาที) */
export async function runMonitor() {
  const runtime = await runtimeChecks();
  const [database, queue] = runtime;
  if (database.level === 'fail') {
    logger.error('monitor.database_unavailable');
    // ฐานข้อมูลล่ม = อ่านค่าตั้ง Telegram ไม่ได้ → ส่งผ่าน env token + chat สำรอง (monitor-telegram.ts)
    await alertDatabaseDown(database.detail);
    return {
      level: 'fail',
      issues: runtime
        .filter((check) => check.level === 'fail')
        .map((check) => check.key),
      alerted: false,
    };
  }
  await alertDatabaseRecovered();
  const prev = await readState();
  const shopUrl = new URL(env().SITE_URL);
  const probeEnabled = !isLocalSupabase() && shopUrl.protocol === 'https:';
  const [storefront, proxy] = await Promise.all([
    probeEnabled ? probeStorefront(shopUrl, prev?.storefront) : null,
    checkWepayProxy(),
  ]);
  const now = new Date();
  const canRecover =
    database.level === 'ok' &&
    (!prev?.last_recovery_at ||
      now.getTime() - Date.parse(prev.last_recovery_at) >=
        RECOVERY_COOLDOWN_MS);
  const recovery = canRecover
    ? queue.pending
      ? 'outbox'
      : storefront?.level === 'warn' && env().REDIS_URL
        ? 'cache'
        : null
    : null;
  const checks: Check[] = [...runtime];
  if (storefront) checks.push(storefrontCheck(storefront));
  if (proxy) checks.push(proxy);
  const { text, state } = decideAlert(prev, checks, now);

  const { data: committed, error } = await db().rpc('save_monitor_result', {
    p_previous: prev,
    p_state: {
      ...state,
      storefront,
      checked_at: now.toISOString(),
      last_recovery_at: recovery
        ? now.toISOString()
        : (prev?.last_recovery_at ?? null),
      last_recovery_kind: recovery ?? prev?.last_recovery_kind ?? null,
      version: env().VERCEL_GIT_COMMIT_SHA ?? prev?.version ?? null,
    },
    p_message: text,
  });
  if (error) throw error;
  // Telegram: ระบบมีปัญหา/กลับมาปกติ (ส่งตรง) + อัปเดตเวอร์ชัน (ผ่านคิว queue_telegram เช็กสวิตช์ on_deploy เอง)
  if (committed && text) await sendSystemTelegram(text);
  const deployed = committed
    ? deployMessage(prev?.version, env().VERCEL_GIT_COMMIT_SHA, env().VERCEL_GIT_COMMIT_MESSAGE)
    : null;
  if (deployed) {
    const { error: queueError } = await db().rpc('queue_telegram', { p_event: 'deploy', p_text: deployed });
    if (queueError) logger.warn('monitor.deploy_queue_failed');
  }
  if (committed && recovery) {
    try {
      if (recovery === 'outbox') {
        const result = await runOutbox({ limit: 5 });
        logger.info('monitor.queue_recovery', result);
      } else {
        // อุ่นเฉพาะแคชเนื้อหาและหมวดหมู่สาธารณะ ใช้ TTL เดิมและไม่ล้างแคชทั้งระบบ
        await Promise.all([
          settingsService.getContent(),
          categoryService.list(),
        ]);
        logger.info('monitor.cache_warmed');
      }
    } catch {
      logger.warn('monitor.recovery_failed', { recovery });
    }
  }
  return {
    level: state.level,
    issues: state.issues,
    alerted: Boolean(committed && text),
    recovery_attempted: Boolean(committed && recovery),
  };
}
