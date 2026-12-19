/**
 * ผู้ให้บริการเติมเกม — คิวส่งของ (orders/game-delivery.ts) เรียก run() ทีละงาน
 * แล้วนำผลไปบันทึกด้วย settle_game_delivery() ในฐานข้อมูล
 *
 * เพิ่มผู้ให้บริการใหม่ในอนาคต: เขียน object ที่มี run(job) แบบเดียวกัน
 * แล้วเลือกใช้จากรูปแบบ provider_sku ใน pickProvider() (orders/game-delivery.ts)
 */
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';

import { parseWepaySku, payRef1, priceText } from './game-topup.rules';
import { learnRate, type WepayType } from './topup-pricing';
import { wepay } from './wepay.client';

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
  /** รหัสบัตร (cashcard) แบบข้อความ → คิวเข้ารหัสก่อนบันทึก (ห้ามใส่ใน reason) */
  secret?: string;
};

/**
 * ผลสำเร็จตามประเภท: บัตร = sms คือรหัสบัตร → แยกเป็น secret (เข้ารหัสเก็บใน inventory)
 * และไม่ใส่รหัสลงหมายเหตุ/ล็อก · ประเภทอื่น sms เป็นแค่ข้อความยืนยัน เก็บเป็นหมายเหตุได้
 */
export function successOutcome(
  type: string,
  reference: string | null,
  sms: string,
): DeliveryOutcome {
  if (type === 'cashcard')
    return {
      status: 'succeeded',
      reference,
      reason: 'ได้รับรหัสบัตรจาก wePAY แล้ว',
      secret: sms || 'ไม่ได้รับรหัสบัตร กรุณาติดต่อร้าน',
    };
  return { status: 'succeeded', reference, reason: sms || undefined };
}

/** ทุนจริงจาก total_amount: เก็บลงรายการสั่งซื้อ + เรียนรู้ส่วนลด % ของค่าย (ไม่ทับค่าที่แอดมินกรอก) */
async function recordRealCost(
  itemId: string,
  type: string,
  company: string,
  amount: string,
  total: number,
) {
  const face = Number(amount);
  if (!(face > 0) || !(total > 0) || total > face * 1.5) return;
  await db()
    .from('order_items')
    .update({ unit_cost_satang: Math.round(total * 100) })
    .eq('id', itemId);
  // จ่ายบิล: total = ยอดบิล + ค่าธรรมเนียม ไม่ใช่ส่วนลด → บันทึกทุนอย่างเดียว
  if (type === 'billpay') return;
  await learnRate(
    type as WepayType,
    company,
    { discount_percent: Math.max(0, (1 - total / face) * 100) },
    'paid',
  );
}

/** ยอดบิล + เลขอ้างอิงของรายการจ่ายบิล (บันทึกโดย place_order) */
async function billOf(itemId: string) {
  const { data } = await db()
    .from('order_items')
    .select('bill_amount_satang, bill_refs')
    .eq('id', itemId)
    .maybeSingle();
  const row = data as {
    bill_amount_satang: number | null;
    bill_refs: { ref2?: string; ref3?: string } | null;
  } | null;
  if (!row?.bill_amount_satang) return null;
  return {
    amount_satang: Number(row.bill_amount_satang),
    refs: { ref2: row.bill_refs?.ref2 || null, ref3: row.bill_refs?.ref3 || null },
  };
}

export interface GameProvider {
  run(
    job: DeliveryJob,
    opts: { reviewAfterMinutes: number },
  ): Promise<DeliveryOutcome>;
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
      return {
        status: 'review',
        reference: null,
        reason: 'รหัสแพ็กเกจ wePAY ผิดรูปแบบ',
      };
    const late = minutesSince(job.queued_at) > reviewAfterMinutes;
    const wait = (reason: string): DeliveryOutcome =>
      late
        ? { status: 'review', reference: null, reason }
        : { status: 'processing', reference: null, retrySeconds: 60 };

    // มีเลขรายการแล้ว → ถามผล
    if (job.reference) {
      const result = await wepay.output(job.reference).catch((err: unknown) => {
        logger.warn('wepay.output_failed', {
          item: job.item_id,
          err: String(err),
        });
        return null;
      });
      if (result?.status === 'succeeded')
        return successOutcome(sku.type, job.reference, result.sms);
      if (result?.status === 'failed')
        return {
          status: 'refunded',
          reference: job.reference,
          reason: `wePAY แจ้งไม่สำเร็จ${result.sms && sku.type !== 'cashcard' ? `: ${result.sms}` : ''}`,
        };
      return wait(`ยังไม่ได้ผลจาก wePAY เกิน ${reviewAfterMinutes} นาที`);
    }

    // ยังไม่มีเลขรายการ → ส่ง (ส่งซ้ำด้วย dest_ref เดิมได้ wePAY จะตอบ 30016 ไม่ตัดเงินซ้ำ)
    // จ่ายบิล: ยอดบิล + เลขอ้างอิงที่ 2/3 อยู่ในรายการสั่งซื้อ (sku ลงท้าย .0 ไม่ใช่ยอดจริง)
    const bill = sku.type === 'billpay' ? await billOf(job.item_id) : null;
    if (sku.type === 'billpay' && !bill)
      return { status: 'review', reference: null, reason: 'ไม่พบยอดบิลของรายการนี้' };
    const amount = bill ? priceText(bill.amount_satang / 100) : sku.amount;
    let res: Awaited<ReturnType<typeof wepay.pay>>;
    try {
      res = await wepay.pay({
        destRef: job.dest_ref,
        type: sku.type,
        company: sku.company,
        amount,
        ref1: payRef1(sku.type, job.uid, job.server),
        ref2: bill?.refs.ref2,
        ref3: bill?.refs.ref3,
      });
    } catch (err) {
      // เน็ตหลุด/หมดเวลา: ไม่รู้ว่าถึง wePAY ไหม → ลองส่งซ้ำรอบหน้า (ปลอดภัยด้วย dest_ref)
      logger.warn('wepay.pay_failed', { item: job.item_id, err: String(err) });
      return wait('ติดต่อ wePAY ไม่ได้ ยังไม่ทราบผลรายการ');
    }
    switch (res.decision) {
      case 'accepted':
        if (res.totalAmount)
          await recordRealCost(
            job.item_id,
            sku.type,
            sku.company,
            amount,
            res.totalAmount,
          ).catch((err: unknown) =>
            logger.warn('wepay.cost_record_failed', {
              item: job.item_id,
              err: String(err),
            }),
          );
        return {
          status: 'processing',
          reference: res.transactionId,
          retrySeconds: 90,
        };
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
