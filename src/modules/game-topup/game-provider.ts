/**
 * ผู้ให้บริการเติมเกม — คิวส่งของ (orders/game-delivery.ts) เรียก run() ทีละงาน
 * แล้วนำผลไปบันทึกด้วย settle_game_delivery() ในฐานข้อมูล
 *
 * เพิ่มผู้ให้บริการใหม่ในอนาคต: เขียน object ที่มี run(job) แบบเดียวกัน
 * แล้วเลือกใช้จากรูปแบบ provider_sku ใน pickProvider() (orders/game-delivery.ts)
 */
import { logger } from '../../common/logger/logger';

import { parseWepaySku } from './game-topup.rules';
import { ref1Of, wepay } from './wepay.client';

export type DeliveryJob = {
  item_id: string;
  token: string;
  attempt: number;
  reference: string | null; // wePAY transaction_id (มีหลังส่งรายการสำเร็จ)
  sku: string;
  uid: string;
  server: string | null;
  dest_ref: string;
  is_test: boolean;
  queued_at: string | null;
};

export type DeliveryOutcome = {
  status: 'processing' | 'succeeded' | 'review' | 'refunded';
  reference: string | null;
  reason?: string;
  retrySeconds?: number;
};

export interface GameProvider {
  run(job: DeliveryJob, opts: { reviewAfterMinutes: number }): Promise<DeliveryOutcome>;
}

const minutesSince = (iso: string | null) =>
  iso ? (Date.now() - new Date(iso).getTime()) / 60_000 : 0;

/**
 * wePAY: ส่งรายการครั้งแรก → ได้ transaction_id → รอ webhook (ปกติ 1–5 นาที)
 * ถ้า webhook ไม่มา ระบบถามผลเองทุก ~1 นาที · เกินเวลาที่ตั้ง = ส่งให้ทีมงานตรวจ (ไม่คืนเงินเอง
 * เพราะยังไม่รู้ผลจริง) · wePAY ตอบล้มเหลวแน่นอน = คืนเงินเข้ากระเป๋าลูกค้าอัตโนมัติ
 */
export const wepayProvider: GameProvider = {
  async run(job, { reviewAfterMinutes }) {
    const sku = parseWepaySku(job.sku);
    if (!sku)
      return { status: 'review', reference: null, reason: 'รหัสแพ็กเกจ wePAY ผิดรูปแบบ' };
    const late = minutesSince(job.queued_at) > reviewAfterMinutes;
    const wait = (reason: string): DeliveryOutcome =>
      late
        ? { status: 'review', reference: null, reason }
        : { status: 'processing', reference: null, retrySeconds: 60 };

    // มีเลขรายการแล้ว → ถามผล
    if (job.reference) {
      const result = await wepay.output(job.reference).catch((err: unknown) => {
        logger.warn('wepay.output_failed', { item: job.item_id, err: String(err) });
        return null;
      });
      if (result?.status === 'succeeded')
        return { status: 'succeeded', reference: job.reference, reason: result.sms };
      if (result?.status === 'failed')
        return {
          status: 'refunded',
          reference: job.reference,
          reason: `wePAY แจ้งเติมไม่สำเร็จ${result.sms ? `: ${result.sms}` : ''}`,
        };
      return wait(`ยังไม่ได้ผลจาก wePAY เกิน ${reviewAfterMinutes} นาที`);
    }

    // ยังไม่มีเลขรายการ → ส่ง (ส่งซ้ำด้วย dest_ref เดิมได้ wePAY จะตอบ 30016 ไม่ตัดเงินซ้ำ)
    let res: Awaited<ReturnType<typeof wepay.pay>>;
    try {
      res = await wepay.pay({
        destRef: job.dest_ref,
        type: sku.type,
        company: sku.company,
        amount: sku.amount,
        ref1: ref1Of(job.uid, job.server),
      });
    } catch (err) {
      // เน็ตหลุด/หมดเวลา: ไม่รู้ว่าถึง wePAY ไหม → ลองส่งซ้ำรอบหน้า (ปลอดภัยด้วย dest_ref)
      logger.warn('wepay.pay_failed', { item: job.item_id, err: String(err) });
      return wait('ติดต่อ wePAY ไม่ได้ ยังไม่ทราบผลรายการ');
    }
    switch (res.decision) {
      case 'accepted':
        return { status: 'processing', reference: res.transactionId, retrySeconds: 90 };
      case 'duplicate':
        return wait('wePAY แจ้งว่ารายการนี้ส่งไปแล้ว แต่ยังไม่ได้รับผล');
      case 'retry':
        return wait(res.message);
      case 'review':
        return { status: 'review', reference: null, reason: res.message };
      case 'reject':
        return { status: 'refunded', reference: null, reason: res.message };
    }
  },
};
