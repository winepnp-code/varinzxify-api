import { randomInt } from 'node:crypto';
import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { cached } from '../../shared/cache/cache';
import { afterOrderPaid } from '../orders/order.fulfillment';
import {
  createFeelFreePayQr,
  feelFreePayAmount,
  matchesFeelFreePay,
  queryFeelFreePay,
} from './feelfreepay.client';
import {
  feelFreePayForCheckout,
  feelFreePayQueryKey,
} from './feelfreepay.config';
import { paymentRepository } from './payment.repository';

const PROVIDER = 'feelfreepay';
const referenceSchema = z.object({
  referenceNo: z.string().regex(/^8\d{14}$/),
  ffpReferenceNo: z.string().min(1).max(64),
  amount: z.union([z.number(), z.string()]),
});
const callbackSchema = referenceSchema.extend({
  currencyCode: z.union([z.string(), z.number()]),
  resultCode: z.string(),
});
const columns =
  'id, order_id, status, provider_charge_id, amount_satang, qr_url, expires_at';
type Payment = {
  id: string;
  order_id: string;
  status: string;
  provider_charge_id: string;
  amount_satang: number;
  qr_url: string;
  expires_at: string;
};

async function findPayment(
  column: 'order_id' | 'provider_charge_id',
  value: string,
) {
  const { data, error } = await db()
    .from('payments')
    .select(columns)
    .eq('provider', PROVIDER)
    .eq(column, value)
    .maybeSingle();
  if (error) throw error;
  return data as Payment | null;
}

function qr(payment: { qr_url: string; expires_at: string }) {
  if (Date.parse(payment.expires_at) <= Date.now())
    throw errors.conflict('qr_expired', 'คิวอาร์หมดเวลา กรุณาสั่งซื้อใหม่');
  return {
    type: 'qr' as const,
    qr_url: payment.qr_url,
    expires_at: payment.expires_at,
  };
}

export async function startFeelFreePay(
  orderId: string,
  amountSatang: number,
  expiresAt: Date,
) {
  const existing = await findPayment('order_id', orderId);
  if (existing) {
    if (existing.status === 'successful') return { type: 'paid' as const };
    if (existing.status !== 'pending')
      throw errors.conflict('order_closed', 'คำสั่งซื้อนี้ปิดแล้ว');
    return qr(existing);
  }
  const config = await feelFreePayForCheckout();
  if (!config) return null;
  if (expiresAt.getTime() <= Date.now())
    throw errors.conflict('qr_expired', 'คิวอาร์หมดเวลา กรุณาสั่งซื้อใหม่');
  const referenceNo = `8${String(randomInt(100_000_000_000_000)).padStart(14, '0')}`;
  const qrUrl = await createFeelFreePayQr({
    ...config,
    referenceNo,
    amountSatang,
  });
  const next = qr({ qr_url: qrUrl, expires_at: expiresAt.toISOString() });
  try {
    await paymentRepository.create({
      order_id: orderId,
      method: 'promptpay',
      provider: PROVIDER,
      provider_charge_id: referenceNo,
      amount_satang: amountSatang,
      qr_url: qrUrl,
      expires_at: next.expires_at,
    });
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (error.cause as { code?: string } | undefined)?.code !== '23505'
    )
      throw error;
    const winner = await findPayment('order_id', orderId);
    if (winner?.status === 'successful') return { type: 'paid' as const };
    if (winner?.status !== 'pending') throw error;
    return qr(winner);
  }
  return next;
}

async function transactions(payment: Payment, poll = false) {
  const load = async () =>
    (
      await queryFeelFreePay(
        payment.provider_charge_id,
        await feelFreePayQueryKey(),
      )
    ).filter((txn) =>
      matchesFeelFreePay(
        txn,
        payment.provider_charge_id,
        payment.amount_satang,
      ),
    );
  return poll ? cached(`feelfreepay:v1:query:${payment.id}`, 6, load) : load();
}

async function settle(payment: Payment, providerReference?: string) {
  const txns = await transactions(payment, !providerReference);
  if (
    !txns.some(
      (txn) =>
        txn.status === 'S' &&
        (!providerReference || txn.ffpReferenceNo === providerReference),
    )
  )
    return null;

  const changed = unwrap(
    await db().rpc('settle_feelfreepay', {
      p_order: payment.order_id,
      p_payment: payment.id,
      p_amount: payment.amount_satang,
    }),
  ) as boolean;
  if (changed) await afterOrderPaid(payment.order_id);
  return changed;
}

export async function pollFeelFreePay(orderId: string) {
  const payment = await findPayment('order_id', orderId);
  return payment?.status === 'pending' && settle(payment);
}

export async function checkFeelFreePayAsAdmin(
  actor: Actor | null,
  orderId: string,
) {
  requirePermission(actor, 'payments.manage');
  const payment = await findPayment('order_id', z.uuid().parse(orderId));
  if (!payment) throw errors.notFound('รายการชำระเงิน FeelFreePay');
  if (payment.status === 'successful') return { paid: true };
  const changed = await settle(payment);
  if (changed === null)
    throw errors.conflict('payment_not_settled', 'FeelFreePay ยังไม่ยืนยันยอดชำระ');
  if (
    !changed &&
    (await findPayment('order_id', orderId))?.status !== 'successful'
  )
    throw errors.conflict(
      'order_closed',
      'พบยอดชำระ กรุณาตรวจสอบสถานะคำสั่งซื้อและการคืนเงิน',
    );
  return { paid: true };
}

export async function confirmFeelFreePay(payload: unknown) {
  const { referenceNo, ffpReferenceNo, amount, currencyCode, resultCode } =
    callbackSchema.parse(payload);
  if (resultCode !== '00' || String(currencyCode) !== '764') return;
  const payment = await findPayment('provider_charge_id', referenceNo);
  if (
    payment &&
    ['pending', 'expired'].includes(payment.status) &&
    feelFreePayAmount(amount) === payment.amount_satang
  ) {
    if ((await settle(payment, ffpReferenceNo)) === null)
      throw new AppError(
        503,
        'payment_not_settled',
        'รอผลยืนยันการชำระเงินจาก FeelFreePay',
      );
  }
}

export async function verifyFeelFreePay(payload: unknown) {
  const { referenceNo, ffpReferenceNo, amount } =
    referenceSchema.parse(payload);
  const response = (resultCode: string) => ({
    resultCode,
    referenceNo,
    ffpReferenceNo,
  });
  const payment = await findPayment('provider_charge_id', referenceNo);
  if (!payment) return response('11');
  if (feelFreePayAmount(amount) !== payment.amount_satang)
    return response('14');
  if (payment.status === 'successful') return response('21');
  if (
    payment.status !== 'pending' ||
    Date.parse(payment.expires_at) <= Date.now()
  )
    return response('22');

  const txn = (await transactions(payment)).find(
    (row) => row.ffpReferenceNo === ffpReferenceNo,
  );
  if (!txn) return response('12');
  if (txn.status === 'S') return response('21');
  return response(txn.status === 'G' || txn.status === 'A' ? '00' : '90');
}
