import { unwrap } from '../../common/http/http';
import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { logger } from '../../common/logger/logger';
import { isLocalSupabase } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';

export const mockGameDeliveryEnabled = () =>
  process.env.NODE_ENV !== 'production' &&
  process.env.GAME_DELIVERY_MOCK === 'true' &&
  isLocalSupabase();

export function oneGameDelivery<T>(
  value: T | T[] | null | undefined,
): T | null {
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
}

type Job = {
  item_id: string;
  token: string;
  attempt: number;
  reference: string | null;
  sku: string;
  uid: string;
  server: string | null;
};
type Outcome = {
  status: 'processing' | 'succeeded' | 'review';
  reference: string;
  reason?: string;
};
interface GameProvider {
  submit(job: Job, reference: string): Promise<Outcome>;
  check(job: Job, reference: string): Promise<Outcome>;
}

// อ้างอิงรายการเดิมเสมอ ตัวเชื่อมจริงในอนาคตต้องค้นผลได้จากเลขอ้างอิงนี้
const mock: GameProvider = {
  async submit(job, reference) {
    if (job.sku === 'mock_success') return { status: 'succeeded', reference };
    if (job.sku === 'mock_slow' || job.sku === 'mock_timeout')
      return { status: 'processing', reference };
    return { status: 'review', reference, reason: 'ผู้ให้บริการจำลองปฏิเสธรายการ' };
  },
  async check(job, reference) {
    if (job.sku === 'mock_slow') return { status: 'succeeded', reference };
    if (job.attempt >= 3)
      return { status: 'review', reference, reason: 'ยังยืนยันผลจากผู้ให้บริการไม่ได้' };
    return { status: 'processing', reference };
  },
};
let retryTimer: ReturnType<typeof setTimeout> | undefined;

export async function runGameDelivery() {
  if (!mockGameDeliveryEnabled()) return { processed: 0 };
  let processed = 0;
  let awaitingResult = false;
  while (processed < 10) {
    const jobs = unwrap(await db().rpc('claim_game_delivery')) as Job[];
    const job = jobs[0];
    if (!job) break;
    const reference = job.reference ?? `mock-${job.item_id}`;
    // หลัง claim หมดอายุให้ตรวจเลขอ้างอิงก่อน แม้ยังไม่เคยบันทึกคำตอบจากผู้ให้บริการ
    const result =
      job.attempt === 1
        ? await mock.submit(job, reference)
        : await mock.check(job, reference);
    unwrap(
      await db().rpc('finish_game_delivery', {
        p_item: job.item_id,
        p_token: job.token,
        p_status: result.status,
        p_reference: result.reference,
        p_reason: result.reason ?? null,
      }),
    );
    awaitingResult ||= result.status === 'processing';
    processed++;
  }
  if (
    process.env.NODE_ENV === 'development' &&
    (awaitingResult || processed === 10) &&
    !retryTimer
  ) {
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void runGameDelivery().catch(() =>
        logger.warn('game_delivery.mock_retry_failed'),
      );
    }, 11_000);
    retryTimer.unref();
  }
  return { processed };
}

export async function gameDeliveryQueue(actor: Actor | null) {
  requirePermission(actor, 'orders.manage');
  const jobs = unwrap(
    await db()
      .from('game_delivery_jobs')
      .select(
        'order_item_id,status,attempts,provider_reference,review_reason,item:order_items(order:orders(id,order_no))',
      )
      .in('status', ['review', 'queued', 'processing'])
      .order('updated_at', { ascending: false })
      .limit(100),
  );
  return {
    mockEnabled: mockGameDeliveryEnabled(),
    jobs: jobs as unknown as {
      order_item_id: string;
      status: 'review' | 'queued' | 'processing';
      attempts: number;
      provider_reference: string | null;
      review_reason: string | null;
      item: { order: { id: string; order_no: string } };
    }[],
  };
}
