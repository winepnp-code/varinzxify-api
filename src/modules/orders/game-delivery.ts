import { unwrap } from '../../common/http/http';
import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { encryptSecret } from '../../shared/security/services/crypto.service';
import {
  type DeliveryJob,
  type DeliveryOutcome,
  type GameProvider,
  wepayProvider,
} from '../game-topup/game-provider';
import {
  gameTopupLive,
  gameTopupSettings,
  parseWepaySku,
} from '../game-topup/game-topup.rules';

import { mockGameDeliveryEnabled } from './game-delivery.mock';

export { mockGameDeliveryEnabled };

/**
 * คิวส่งของเติมเกม (ตาราง game_delivery_jobs)
 *   เงินเข้า → trigger ใส่คิว → runGameDelivery() (เรียกทันทีหลังจ่าย + cron /api/cron/deliver-game ทุกนาที)
 *   หยิบงาน claim_game_delivery → ผู้ให้บริการ run() → บันทึกผล settle_game_delivery
 * ผู้ให้บริการจริง: wePAY (modules/game-topup) · ผู้ให้บริการจำลอง: ใช้กับคำสั่งซื้อทดสอบเท่านั้น
 */
export function oneGameDelivery<T>(
  value: T | T[] | null | undefined,
): T | null {
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
}

// ผู้ให้บริการจำลอง (sku: mock_success / mock_slow / mock_timeout / อื่นๆ = ปฏิเสธ)
const mock: GameProvider = {
  async run(job) {
    const reference = job.reference ?? `mock-${job.item_id}`;
    if (job.attempt === 1) {
      if (job.sku === 'mock_success') return { status: 'succeeded', reference };
      if (job.sku === 'mock_slow' || job.sku === 'mock_timeout')
        return { status: 'processing', reference };
      return {
        status: 'review',
        reference,
        reason: 'ผู้ให้บริการจำลองปฏิเสธรายการ',
      };
    }
    if (job.sku === 'mock_slow') return { status: 'succeeded', reference };
    if (job.attempt >= 3)
      return { status: 'review', reference, reason: 'ยังยืนยันผลจากผู้ให้บริการไม่ได้' };
    return { status: 'processing', reference };
  },
};

/** เลือกผู้ให้บริการจากรูปแบบ provider_sku */
function pickProvider(job: DeliveryJob, live: boolean): GameProvider | null {
  if (parseWepaySku(job.sku)) return live ? wepayProvider : null;
  if (job.is_test && mockGameDeliveryEnabled()) return mock;
  return null;
}

let retryTimer: ReturnType<typeof setTimeout> | undefined;

export async function runGameDelivery() {
  const live = await gameTopupLive();
  if (!live && !mockGameDeliveryEnabled()) return { processed: 0 };
  const settings = await gameTopupSettings();
  let processed = 0;
  let awaitingResult = false;
  while (processed < 10) {
    const jobs = unwrap(
      await db().rpc('claim_game_delivery', { p_live: live }),
    ) as DeliveryJob[];
    const job = jobs[0];
    if (!job) break;
    const provider = pickProvider(job, live);
    const result: DeliveryOutcome = provider
      ? await provider
          .run(job, { reviewAfterMinutes: settings.review_after_minutes })
          .catch((err: unknown) => {
            logger.error('game_delivery.provider_error', {
              item: job.item_id,
              err,
            });
            return {
              status: 'review' as const,
              reference: null,
              reason: 'ระบบเติมเกมขัดข้อง กรุณาตรวจสอบ',
            };
          })
      : {
          status: 'review',
          reference: null,
          reason: 'ยังไม่ได้เปิดผู้ให้บริการของแพ็กเกจนี้',
        };
    unwrap(
      await db().rpc('settle_game_delivery', {
        p_item: job.item_id,
        p_token: job.token,
        p_status: result.status,
        p_reference: result.reference,
        p_note: result.reason ?? null,
        p_retry_seconds: result.retrySeconds ?? 10,
        // รหัสบัตร → เข้ารหัสก่อนส่งเข้าฐานข้อมูล (เก็บใน inventory ที่ส่งมอบแล้ว ลูกค้าดูได้ที่หน้าคำสั่งซื้อ)
        p_secret_enc: result.secret
          ? encryptSecret(result.secret, requireEnv('INVENTORY_ENCRYPTION_KEY'))
          : null,
      }),
    );
    awaitingResult ||= result.status === 'processing';
    processed++;
  }
  // เครื่องนักพัฒนา (ไม่มี cron): วนถามผลเองจนกว่าจะจบ
  if (
    process.env.NODE_ENV === 'development' &&
    (awaitingResult || processed === 10) &&
    !retryTimer
  ) {
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void runGameDelivery().catch(() =>
        logger.warn('game_delivery.retry_failed'),
      );
    }, 11_000);
    retryTimer.unref();
  }
  return { processed };
}

export type GameDeliveryRow = {
  order_item_id: string;
  status: 'review' | 'queued' | 'processing' | 'succeeded' | 'refunded';
  attempts: number;
  provider_reference: string | null;
  review_reason: string | null;
  dest_ref: string | null;
  provider_note: string | null;
  refunded_satang: number | null;
  updated_at: string;
  item: {
    provider_sku: string | null;
    player_uid: string | null;
    player_server: string | null;
    unit_price_satang: number;
    order: { id: string; order_no: string };
  };
};

/** หน้าแอดมิน /admin/game-delivery: งานที่ยังไม่จบ (+ ที่จบล่าสุดเมื่อขอ) */
export async function gameDeliveryQueue(actor: Actor | null, recent = false) {
  requirePermission(actor, 'orders.manage');
  const jobs = unwrap(
    await db()
      .from('game_delivery_jobs')
      .select(
        'order_item_id,status,attempts,provider_reference,review_reason,dest_ref,provider_note,refunded_satang,updated_at,item:order_items(provider_sku,player_uid,player_server,unit_price_satang,order:orders(id,order_no))',
      )
      .in(
        'status',
        recent ? ['succeeded', 'refunded'] : ['review', 'queued', 'processing'],
      )
      .order('updated_at', { ascending: false })
      .limit(100),
  );
  return {
    mockEnabled: mockGameDeliveryEnabled(),
    live: await gameTopupLive(),
    jobs: jobs as unknown as GameDeliveryRow[],
  };
}
