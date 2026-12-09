import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { acceptSlip } from '../../shared/payments';
import { getSlipVerifier } from '../../shared/payments/services/slip.service';
import { afterOrderPaid } from '../orders/order.fulfillment';

import { paymentRepository } from './payment.repository';

export type SlipCheckOutcome =
  | { status: 'approved'; message: string }
  | { status: 'pending'; message: string }
  | { status: 'rejected'; message: string };

/**
 * ตรวจสลิปหนึ่งใบ (เรียกตอนลูกค้าส่งสลิป และจาก job ตรวจซ้ำ)
 * ผ่านทุกเงื่อนไข → อนุมัติ + ยืนยันชำระ + ส่งของอัตโนมัติ · ไม่แน่ใจ → รอแอดมิน · สลิปเสีย/ซ้ำ → ปฏิเสธให้ส่งใหม่
 */
export async function checkSlip(slipId: string): Promise<SlipCheckOutcome> {
  const { data: row, error } = await db()
    .from('payment_slips')
    .select(
      'id, status, storage_path, payment:payments(id, order_id, amount_satang, order:orders(id, status, amount_satang, created_at))',
    )
    .eq('id', slipId)
    .single();
  if (error || !row) throw error ?? new Error('slip not found');
  const slip = row as unknown as {
    id: string;
    status: string;
    storage_path: string;
    payment: {
      id: string;
      order_id: string;
      amount_satang: number;
      order: {
        id: string;
        status: string;
        amount_satang: number;
        created_at: string;
      };
    };
  };
  if (slip.status !== 'pending')
    return {
      status: slip.status === 'approved' ? 'approved' : 'rejected',
      message: 'ตรวจแล้ว',
    };

  const pending = async (
    reason: string,
    extra: Record<string, unknown> = {},
  ) => {
    await db()
      .from('payment_slips')
      .update({ review_reason: reason, ...extra })
      .eq('id', slip.id)
      .eq('status', 'pending');
    return {
      status: 'pending' as const,
      message: 'ได้รับสลิปแล้ว รอเจ้าหน้าที่ตรวจสอบ',
    };
  };
  const reject = async (
    reason: string,
    extra: Record<string, unknown> = {},
  ) => {
    await db()
      .from('payment_slips')
      .update({
        status: 'rejected',
        review_reason: reason,
        reviewed_at: new Date().toISOString(),
        ...extra,
      })
      .eq('id', slip.id)
      .eq('status', 'pending');
    return { status: 'rejected' as const, message: reason };
  };

  const verifier = getSlipVerifier();
  const [{ data: cfgRow }, { data: payRow }] = await Promise.all([
    db()
      .from('store_settings')
      .select('value')
      .eq('key', 'slip_verify')
      .maybeSingle(),
    db()
      .from('store_settings')
      .select('value')
      .eq('key', 'payment_info')
      .maybeSingle(),
  ]);
  const cfg = ((cfgRow as { value?: unknown } | null)?.value ?? {}) as {
    auto_approve?: boolean;
    max_age_minutes?: number;
  };
  const pay = ((payRow as { value?: unknown } | null)?.value ?? {}) as {
    account_no?: string;
    promptpay_id?: string;
    accounts?: { account_no?: string; enabled?: boolean }[];
  };
  if (!verifier || cfg.auto_approve === false) return pending('ตรวจด้วยเจ้าหน้าที่');

  const file = await db()
    .storage.from('payment-slips')
    .download(slip.storage_path);
  if (file.error || !file.data) return pending('เปิดไฟล์สลิปไม่ได้');

  const result = await verifier.verify({
    image: file.data,
    filename: slip.storage_path.split('/').pop() ?? 'slip.jpg',
  });
  logger.info('slip.verify', {
    slip: slip.id,
    provider: verifier.name,
    status: result.status,
  });

  if (result.status === 'invalid')
    return reject(result.reason, { verify_provider: verifier.name });
  if (result.status === 'unavailable')
    return pending(result.reason, { verify_provider: verifier.name });
  if (result.status === 'retry_later') {
    return pending(result.reason, {
      verify_provider: verifier.name,
      verify_result: {
        retry_at: new Date(
          Date.now() + result.retryAfterMinutes * 60_000,
        ).toISOString(),
      },
    });
  }

  const s = result.slip;
  const evidence = {
    verify_provider: verifier.name,
    verified_amount_satang: s.amountSatang,
    // เก็บเฉพาะข้อมูลที่ใช้ตัดสิน (ไม่เก็บชื่อ/บัญชีผู้โอนเต็ม — PDPA)
    verify_result: {
      trans_ref: s.transRef,
      transferred_at: s.transferredAt?.toISOString() ?? null,
      receiver_account: s.receiver.account,
      sending_bank: s.sendingBank,
    },
  };
  // transRef unique ทั้งระบบ: สลิปเดียวใช้ซ้ำไม่ได้
  const { error: refErr } = await db()
    .from('payment_slips')
    .update({ trans_ref: s.transRef, ...evidence })
    .eq('id', slip.id);
  if (refErr) {
    if (refErr.code === '23505') return reject('สลิปนี้ถูกใช้กับคำสั่งซื้ออื่นแล้ว');
    throw refErr;
  }

  const decision = acceptSlip(s, {
    expectedAmountSatang: slip.payment.order.amount_satang,
    // บัญชีผู้รับที่ยอมรับ: บัญชีเดิม + พร้อมเพย์ + ทุกบัญชีที่เปิดแสดงในหน้าชำระเงิน
    receiverAccounts: [
      pay.account_no ?? '',
      pay.promptpay_id ?? '',
      ...(pay.accounts ?? [])
        .filter((a) => a.enabled !== false)
        .map((a) => a.account_no ?? ''),
    ],
    orderCreatedAt: new Date(slip.payment.order.created_at),
    maxAgeMinutes: cfg.max_age_minutes ?? 1440,
  });
  if (!decision.ok) return pending(decision.reasons.join(', '));

  const { error: apErr } = await db()
    .from('payment_slips')
    .update({
      status: 'approved',
      auto_verified: true,
      reviewed_at: new Date().toISOString(),
      review_reason: null,
    })
    .eq('id', slip.id)
    .eq('status', 'pending');
  if (apErr) throw apErr;

  if (slip.payment.order.status !== 'pending') {
    // คำสั่งซื้อหมดเวลาไปแล้ว: เงินเข้าจริง → ให้แอดมินจัดการ (ส่งของ/คืนเงิน)
    await db()
      .from('payment_slips')
      .update({ review_reason: 'เงินเข้าหลังคำสั่งซื้อหมดเวลา ต้องจัดการโดยเจ้าหน้าที่' })
      .eq('id', slip.id);
    return {
      status: 'pending',
      message: 'ได้รับเงินแล้ว เจ้าหน้าที่จะติดต่อกลับเพื่อส่งสินค้า',
    };
  }
  const changed = await paymentRepository.markPaid(
    slip.payment.order_id,
    slip.payment.id,
    slip.payment.amount_satang,
  );
  if (changed) await afterOrderPaid(slip.payment.order_id);
  return { status: 'approved', message: 'ตรวจสลิปผ่าน ชำระเงินสำเร็จ' };
}
