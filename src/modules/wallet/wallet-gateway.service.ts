import { z } from 'zod';

import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { env } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import type { OmiseCharge } from '../../shared/payments/omise';
import { getOmise } from '../../shared/payments/services/omise.service';
import { settingsService } from '../settings';
import { createCreditQr, creditQrFields, creditQrReady, creditQrView, qrProviders, reconcileCreditQr, type CreditQr } from './credit-qr';
import { creditQuote, creditRules, walletTopupQrOnly } from './credit-rules';
import { sendTopupAlertsSoon } from './topup-alerts';

const startInput = z.object({
  method: z.enum(['promptpay', 'truemoney']),
  amount_satang: z.number().int().min(2000).max(10_000_000),
  request_id: z.uuid().optional(),
  expected_fee_satang: z.number().int().nonnegative().optional(),
});

type Method = z.infer<typeof startInput>['method'];
type Status = 'pending' | 'approved' | 'rejected' | 'expired' | 'reconcile';
type Topup = {
  id: string;
  amount_satang: number;
  method: Method;
  status: Status;
  provider_charge_id: string | null;
  provider: 'omise';
  fee_bps: number;
  fee_satang: number;
  expires_at: string | null;
  receiver_name: string | null;
};
const fields = creditQrFields;

export function missingGatewayTable(
  error: { code: string; message: string } | null,
) {
  return (
    error?.code === '42P01' ||
    error?.code === 'PGRST205' ||
    (error?.code === 'PGRST000' &&
      error.message.includes(
        'relation "public.wallet_gateway_topups" does not exist',
      ))
  );
}

async function enabledMethods() {
  const { payment_info: info } = await settingsService.getPublic();
  const ready = Boolean(env().OMISE_SECRET_KEY);
  const rules = creditRules.parse(info?.wallet_credit ?? {});
  const qrOnly = walletTopupQrOnly();
  const methods = {
    bank: !qrOnly && info?.bank_transfer !== false,
    promptpay: info?.promptpay === true && (rules.qr_provider === 'omise' ? ready : await creditQrReady(rules)),
    truemoney: !qrOnly && ready && info?.truemoney === true,
  };
  if (!methods.promptpay && !methods.truemoney) return methods;
  const { error } = await db()
    .from('wallet_gateway_topups')
    .select('id')
    .limit(0);
  if (missingGatewayTable(error)) return { ...methods, promptpay: false, truemoney: false };
  if (error) throw error;
  return methods;
}

export async function reconcileWalletCharge(charge: OmiseCharge) {
  const id = z.uuid().safeParse(charge.metadata?.wallet_topup_id);
  if (!id.success || charge.currency.toUpperCase() !== 'THB') return null;
  const method =
    charge.source?.type === 'truemoney_jumpapp'
      ? 'truemoney'
      : charge.source?.type === 'promptpay'
        ? 'promptpay'
        : null;
  if (!method) return null;
  const status: Status =
    charge.status === 'successful' && charge.paid
      ? 'approved'
      : charge.status === 'failed' ||
          charge.status === 'expired' ||
          charge.status === 'reversed'
        ? 'rejected'
        : 'pending';
  const { data, error } = await db().rpc('settle_wallet_gateway_topup', {
    p_id: id.data,
    p_charge: charge.id,
    p_amount: charge.amount,
    p_method: method,
    p_status: status,
  });
  if (error) throw error;
  if (data === 'approved') sendTopupAlertsSoon(); // แจ้งร้านทาง Telegram: เงินเข้ากระเป๋าแล้ว
  return { id: id.data, status: data as Status };
}

function paymentView(
  topup: Topup,
  charge?: OmiseCharge,
) {
  return {
    id: topup.id,
    method: topup.method,
    amount_satang: topup.amount_satang,
    fee_bps: topup.fee_bps,
    fee_satang: topup.fee_satang,
    net_satang: topup.amount_satang - topup.fee_satang,
    reference_no: topup.provider_charge_id,
    expires_at: charge?.expires_at ?? topup.expires_at,
    receiver_name: topup.receiver_name,
    sandbox: false,
    status: topup.status,
    qr_url:
      topup.status === 'pending'
        ? (charge?.source?.scannable_code?.image.download_uri ?? null)
        : null,
    authorize_uri:
      topup.status === 'pending' ? (charge?.authorize_uri ?? null) : null,
  };
}

export const walletGatewayService = {
  async methods(actor: Actor | null) {
    requireActor(actor);
    return enabledMethods();
  },

  async start(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const { expected_fee_satang, ...data } = startInput.parse(input);
    const rules = creditRules.parse((await settingsService.getPublic()).payment_info?.wallet_credit ?? {});
    if (data.request_id) {
      const prior = await db().from('wallet_gateway_topups').select(fields).eq('user_id', a.userId).eq('request_id', data.request_id).maybeSingle();
      if (prior.error) throw prior.error;
      if (prior.data) {
        if (prior.data.amount_satang !== data.amount_satang || prior.data.method !== data.method)
          throw errors.conflict('topup_request_conflict', 'ยอดหรือช่องทางของรายการเดิมไม่ตรง');
        return this.status(actor, prior.data.id);
      }
    }
    if (!(await enabledMethods())[data.method])
      throw errors.unprocessable(
        'topup_method_unavailable',
        'ช่องทางเติมเงินนี้ยังไม่พร้อมใช้งาน',
      );
    const { fee_bps, fee_satang } = creditQuote(rules, 'promptpay', data.amount_satang);
    if (expected_fee_satang !== undefined && expected_fee_satang !== fee_satang)
      throw errors.conflict('fee_changed', 'ค่าธรรมเนียมเปลี่ยน กรุณากลับไปตรวจยอดอีกครั้ง');
    if (data.method === 'promptpay' && rules.qr_provider !== 'omise')
      return createCreditQr(a.userId, rules.qr_provider, rules, { fee_bps, fee_satang, amount_satang: data.amount_satang }, data.request_id);
    // สร้างรายการก่อนเรียกผู้ให้บริการ เพื่อให้ webhook ตรวจยอดและอ้างอิงผู้ใช้ได้
    const topup = unwrap(
      await db()
        .from('wallet_gateway_topups')
        .insert({ ...data, user_id: a.userId, fee_bps: data.method === 'promptpay' ? fee_bps : 0,
          fee_satang: data.method === 'promptpay' ? fee_satang : 0, receiver_name: rules.receiver_name || null,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString() })
        .select(fields)
        .single(),
    ) as Topup;
    const reference = { amountSatang: data.amount_satang, topupId: topup.id };
    const { charge } =
      data.method === 'promptpay'
        ? await getOmise().createPromptPayCharge({
            ...reference,
            expiresAt: new Date(Date.now() + 15 * 60_000),
          })
        : await getOmise().createTrueMoneyCharge({
            ...reference,
            returnUri: new URL(
              `/account/wallet/topup?charge=${topup.id}`,
              env().SITE_URL,
            ).toString(),
          });
    const updated = await reconcileWalletCharge(charge);
    if (!updated || updated.id !== topup.id)
      throw errors.unprocessable(
        'topup_charge_invalid',
        'ตรวจสอบรายการจากผู้ให้บริการไม่สำเร็จ',
      );
    return paymentView({ ...topup, status: updated.status }, charge);
  },

  async status(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    const { data, error } = await db()
      .from('wallet_gateway_topups')
      .select(fields)
      .eq('id', z.uuid().parse(id))
      .eq('user_id', a.userId)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw errors.notFound('รายการเติมเงิน');
    if (qrProviders.includes(data.provider)) {
      const row = data as CreditQr;
      if (row.checked_at && Date.now() - Date.parse(row.checked_at) < 6000) return creditQrView(row);
      return creditQrView(await reconcileCreditQr(row).catch(() => row));
    }
    const topup = data as Topup;
    if (topup.status !== 'pending' || !topup.provider_charge_id)
      return paymentView(topup);
    const charge = await getOmise().retrieveCharge(topup.provider_charge_id);
    if (
      charge.id !== topup.provider_charge_id ||
      charge.metadata.wallet_topup_id !== topup.id
    )
      throw errors.unprocessable(
        'topup_charge_invalid',
        'ตรวจสอบรายการจากผู้ให้บริการไม่สำเร็จ',
      );
    const updated = await reconcileWalletCharge(charge);
    if (!updated)
      throw errors.unprocessable(
        'topup_charge_invalid',
        'ตรวจสอบรายการจากผู้ให้บริการไม่สำเร็จ',
      );
    return paymentView({ ...topup, status: updated.status }, charge);
  },
};
