import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { env } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { getOmise } from '../../shared/payments/services/omise.service';
import { afterOrderPaid } from '../orders/order.fulfillment';
import { walletService } from '../wallet/wallet.service';
import type { OrderView } from '../orders/types/order.type';

import {
  refundInput,
  SLIP_MIME,
  slipReview,
  slipSubmit,
} from './dtos/payment.dto';
import { startFeelFreePay } from './feelfreepay.service';
import { paymentRepository } from './payment.repository';
import { checkSlip, type SlipCheckOutcome } from './slip-check';
import type { PaymentNext } from './types/payment.type';
import { assertUploadedFile } from '../../shared/security/upload-check';

export const paymentService = {
  /** เริ่มชำระเงินตามช่องทางของคำสั่งซื้อ (เรียกครั้งเดียวต่อคำสั่งซื้อ; ถ้ามีอยู่แล้วคืนของเดิม) */
  async start(
    order: Pick<
      OrderView,
      'id' | 'amount_satang' | 'payment_method' | 'reserved_until' | 'payments'
    > & { user_id?: string | null },
  ): Promise<PaymentNext> {
    const existing = order.payments.find((p) => p.status === 'pending');
    if (existing?.qr_url)
      return {
        type: 'qr',
        qr_url: existing.qr_url,
        expires_at: existing.expires_at,
      };
    if (existing?.authorize_uri)
      return { type: 'redirect', url: existing.authorize_uri };
    if (existing && order.payment_method === 'bank_transfer')
      return { type: 'bank_transfer', payment_id: existing.id };

    const expiresAt = order.reserved_until
      ? new Date(order.reserved_until)
      : new Date(Date.now() + 15 * 60_000);
    switch (order.payment_method) {
      case 'promptpay': {
        const feelFreePay = await startFeelFreePay(order.id, order.amount_satang, expiresAt);
        if (feelFreePay) return feelFreePay;
        const { charge, qrUrl } = await getOmise().createPromptPayCharge({
          amountSatang: order.amount_satang,
          orderId: order.id,
          expiresAt,
        });
        await paymentRepository.create({
          order_id: order.id,
          method: 'promptpay',
          provider: 'omise',
          amount_satang: order.amount_satang,
          provider_charge_id: charge.id,
          qr_url: qrUrl,
          expires_at: expiresAt.toISOString(),
        });
        return {
          type: 'qr',
          qr_url: qrUrl,
          expires_at: expiresAt.toISOString(),
        };
      }
      case 'truemoney': {
        const { charge, authorizeUri } = await getOmise().createTrueMoneyCharge(
          {
            amountSatang: order.amount_satang,
            orderId: order.id,
            returnUri: `${env().SITE_URL}/payment?order=${order.id}`,
          },
        );
        await paymentRepository.create({
          order_id: order.id,
          method: 'truemoney',
          provider: 'omise',
          amount_satang: order.amount_satang,
          provider_charge_id: charge.id,
          authorize_uri: authorizeUri,
          expires_at: expiresAt.toISOString(),
        });
        return { type: 'redirect', url: authorizeUri };
      }
      case 'bank_transfer': {
        const p = await paymentRepository.create({
          order_id: order.id,
          method: 'bank_transfer',
          provider: 'bank',
          amount_satang: order.amount_satang,
          expires_at: expiresAt.toISOString(),
        });
        return { type: 'bank_transfer', payment_id: p.id };
      }
      case 'wallet': {
        // ต้องเข้าสู่ระบบ: หักยอดเงิน + ทำเครื่องหมายชำระแล้วใน transaction เดียว
        if (!order.user_id)
          throw errors.unprocessable(
            'login_required',
            'กรุณาเข้าสู่ระบบเพื่อชำระด้วยยอดเงิน',
          );
        const p = await paymentRepository.create({
          order_id: order.id,
          method: 'wallet',
          provider: 'wallet',
          amount_satang: order.amount_satang,
          expires_at: expiresAt.toISOString(),
        });
        const changed = await walletService.payOrder(
          order.user_id,
          order.id,
          p.id,
        );
        if (changed) await afterOrderPaid(order.id);
        return { type: 'paid' };
      }
      default:
        throw errors.badRequest('ช่องทางชำระเงินไม่รองรับ');
    }
  },

  /** สร้าง URL อัปโหลดสลิป (signed, ใช้ได้ครั้งเดียว) — path ผูกกับผู้ใช้ */
  async createSlipUpload(
    actor: Actor | null,
    paymentId: string,
    contentType: string,
  ) {
    const a = requireActor(actor);
    if (!SLIP_MIME.includes(contentType as (typeof SLIP_MIME)[number]))
      throw errors.badRequest('รองรับเฉพาะไฟล์ PNG, JPG, WEBP');
    await assertOwnPayment(a, paymentId);
    const ext =
      contentType === 'image/png'
        ? 'png'
        : contentType === 'image/webp'
          ? 'webp'
          : 'jpg';
    const path = `${a.userId}/${paymentId}-${Date.now()}.${ext}`;
    const res = await db()
      .storage.from('payment-slips')
      .createSignedUploadUrl(path);
    if (res.error) throw res.error;
    return { path, token: res.data.token, signed_url: res.data.signedUrl };
  },

  /** ลูกค้าส่งสลิป → ตรวจอัตโนมัติทันที (ผ่าน = ส่งของเลย) */
  async submitSlip(
    actor: Actor | null,
    input: unknown,
  ): Promise<SlipCheckOutcome> {
    const a = requireActor(actor);
    const data = slipSubmit.parse(input);
    if (!data.storage_path.startsWith(`${a.userId}/`)) throw errors.forbidden();
    const payment = await assertOwnPayment(a, data.payment_id);
    // ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (shared/security/upload-check.ts)
    await assertUploadedFile('payment-slips', data.storage_path, { userId: a.userId });
    // ต่อเวลาจองสินค้าระหว่างรอตรวจ
    await db()
      .from('orders')
      .update({
        reserved_until: new Date(Date.now() + 30 * 60_000).toISOString(),
      })
      .eq('id', payment.order_id)
      .eq('status', 'pending');
    const row = unwrap(
      await db()
        .from('payment_slips')
        .insert({ ...data })
        .select('id')
        .single(),
    ) as { id: string };
    try {
      return await checkSlip(row.id);
    } catch (err) {
      logger.error('slip.check_failed', { slip: row.id, err });
      return { status: 'pending', message: 'ได้รับสลิปแล้ว รอเจ้าหน้าที่ตรวจสอบ' };
    }
  },

  /** สลิปที่รอตรวจของคำสั่งซื้อ (ให้ลูกค้าเห็นสถานะ/เหตุผล) */
  async slipStatus(orderId: string) {
    const { data } = await db()
      .from('payment_slips')
      .select(
        'status, review_reason, created_at, payment:payments!inner(order_id)',
      )
      .eq('payment.order_id', orderId)
      .order('created_at', { ascending: false })
      .limit(1);
    const r = (data?.[0] ?? null) as {
      status: string;
      review_reason: string | null;
    } | null;
    return r ? { status: r.status, reason: r.review_reason } : null;
  },

  /** แอดมินตรวจสลิป → อนุมัติ = ยืนยันชำระเงิน (atomic) */
  async reviewSlip(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'payments.manage');
    const { slip_id, decision, note } = slipReview.parse(input);
    const slip = unwrap(
      await db()
        .from('payment_slips')
        .select('id, status, payment:payments(id, order_id, amount_satang)')
        .eq('id', slip_id)
        .single(),
      'สลิป',
    ) as unknown as {
      id: string;
      status: string;
      payment: { id: string; order_id: string; amount_satang: number };
    };
    if (slip.status !== 'pending')
      throw errors.conflict('already_reviewed', 'สลิปนี้ตรวจแล้ว');

    unwrap(
      await db()
        .from('payment_slips')
        .update({
          status: decision === 'approve' ? 'approved' : 'rejected',
          reviewed_by: a.userId,
          reviewed_at: new Date().toISOString(),
          note,
        })
        .eq('id', slip_id)
        .eq('status', 'pending')
        .select('id')
        .single(),
    );

    if (decision === 'approve') {
      // อนุมัติได้แม้คำสั่งซื้อหมดเวลา: ระบบจองสต๊อกใหม่ ถ้าของหมดจะแจ้ง error ให้คืนเงินแทน
      const changed = unwrap(
        await db().rpc('revive_and_mark_paid', {
          p_order: slip.payment.order_id,
          p_payment: slip.payment.id,
          p_amount: slip.payment.amount_satang,
        }),
      ) as boolean;
      if (changed) await afterOrderPaid(slip.payment.order_id);
    }
    return { ok: true };
  },

  /** เปิดดูสลิปผ่าน signed URL อายุสั้น */
  async slipUrl(actor: Actor | null, path: string) {
    const a = requireActor(actor);
    const canManagePayments = a.permissions.has('payments.manage');
    const canManageWallet = a.permissions.has('wallet.manage');
    if (!canManagePayments && !canManageWallet) throw errors.forbidden();
    // ไฟล์ถูกลบตามระยะเก็บข้อมูลแล้ว (admin/retention.service.ts) → แจ้งชัด ๆ แทน error ของ Storage
    const [slip, topup] = await Promise.all([
      canManagePayments
        ? db().from('payment_slips').select('file_deleted_at').eq('storage_path', path).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      canManageWallet || canManagePayments
        ? db().from('wallet_topups').select('file_deleted_at').eq('storage_path', path).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (slip.error) throw slip.error;
    if (topup.error) throw topup.error;
    if (canManageWallet && !canManagePayments && !topup.data)
      throw errors.notFound('สลิปเติมเงิน');
    const gone = (slip.data as { file_deleted_at: string | null } | null)?.file_deleted_at ??
      (topup.data as { file_deleted_at: string | null } | null)?.file_deleted_at;
    if (gone) throw errors.notFound('รูปสลิป (ลบอัตโนมัติตามระยะเก็บข้อมูลแล้ว)');
    const res = await db()
      .storage.from('payment-slips')
      .createSignedUrl(path, 60);
    if (res.error) throw res.error;
    return { url: res.data.signedUrl };
  },

  async refund(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'payments.manage');
    const data = refundInput.parse(input);
    const payment = unwrap(
      await db()
        .from('payments')
        .select(
          'id, order_id, provider, provider_charge_id, amount_satang, status',
        )
        .eq('id', data.payment_id)
        .single(),
      'การชำระเงิน',
    ) as {
      id: string;
      order_id: string;
      provider: string;
      provider_charge_id: string | null;
      amount_satang: number;
      status: string;
    };
    if (payment.status !== 'successful')
      throw errors.conflict('not_refundable', 'รายการนี้คืนเงินไม่ได้');
    if (data.amount_satang > payment.amount_satang)
      throw errors.unprocessable('refund_too_much', 'ยอดคืนเกินยอดชำระ');
    if (payment.provider === 'feelfreepay')
      throw errors.conflict('external_refund_required', 'กรุณาดำเนินการคืนเงินผ่าน FeelFreePay');
    const { data: waitingGame, error: gameError } = await db()
      .from('order_items')
      .select('id')
      .eq('order_id', payment.order_id)
      .eq('delivery_mode_snapshot', 'provider')
      .is('delivered_at', null)
      .limit(1);
    if (gameError) throw gameError;
    if (waitingGame?.length)
      throw errors.conflict(
        'game_delivery_unsettled',
        'กรุณาตรวจสอบผลเติมเกมให้เรียบร้อยก่อนคืนเงิน',
      );

    let providerRefundId: string | null = null;
    if (payment.provider === 'omise' && payment.provider_charge_id) {
      providerRefundId = (
        await getOmise().refund(payment.provider_charge_id, data.amount_satang)
      ).id;
    }
    unwrap(
      await db()
        .from('refunds')
        .insert({
          payment_id: payment.id,
          amount_satang: data.amount_satang,
          reason: data.reason,
          provider_refund_id: providerRefundId,
          status:
            providerRefundId || payment.provider === 'bank'
              ? 'succeeded'
              : 'pending',
          created_by: a.userId,
        })
        .select('id')
        .single(),
    );
    if (data.amount_satang === payment.amount_satang) {
      await db()
        .from('payments')
        .update({ status: 'refunded' })
        .eq('id', payment.id);
      await db()
        .from('orders')
        .update({ status: 'refunded' })
        .eq('id', payment.order_id);
    }
    logger.info('payment.refund', {
      actor: a.userId,
      payment: payment.id,
      amount: data.amount_satang,
    });
    return { ok: true };
  },
};

async function assertOwnPayment(actor: Actor, paymentId: string) {
  const { data } = await db()
    .from('payments')
    .select('id, order_id, method, status, order:orders(user_id)')
    .eq('id', paymentId)
    .maybeSingle();
  const p = data as {
    order_id: string;
    method: string;
    status: string;
    order: { user_id: string | null };
  } | null;
  if (!p || p.order.user_id !== actor.userId)
    throw errors.notFound('การชำระเงิน');
  if (p.method !== 'bank_transfer' || p.status !== 'pending')
    throw errors.conflict('slip_not_allowed', 'รายการนี้ไม่ต้องแนบสลิป');
  return p;
}
