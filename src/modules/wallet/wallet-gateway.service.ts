import { z } from 'zod';

import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { env } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import type { OmiseCharge } from '../../shared/payments/omise';
import { getOmise } from '../../shared/payments/services/omise.service';
import { settingsService } from '../settings';

const startInput = z.object({
  method: z.enum(['promptpay', 'truemoney']),
  amount_satang: z.number().int().min(2000).max(10_000_000),
});

type Method = z.infer<typeof startInput>['method'];
type Status = 'pending' | 'approved' | 'rejected';
type Topup = {
  id: string;
  amount_satang: number;
  method: Method;
  status: Status;
  provider_charge_id: string | null;
};
const fields = 'id, amount_satang, method, status, provider_charge_id';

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
  const methods = {
    promptpay: ready && info?.promptpay === true,
    truemoney: ready && info?.truemoney === true,
  };
  if (!methods.promptpay && !methods.truemoney) return methods;
  const { error } = await db()
    .from('wallet_gateway_topups')
    .select('id')
    .limit(0);
  if (missingGatewayTable(error)) return { promptpay: false, truemoney: false };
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
  return { id: id.data, status: data as Status };
}

function paymentView(
  topup: Pick<Topup, 'id' | 'status' | 'amount_satang' | 'method'>,
  charge?: OmiseCharge,
) {
  return {
    id: topup.id,
    method: topup.method,
    amount_satang: topup.amount_satang,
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
    const data = startInput.parse(input);
    if (!(await enabledMethods())[data.method])
      throw errors.unprocessable(
        'topup_method_unavailable',
        'ช่องทางเติมเงินนี้ยังไม่พร้อมใช้งาน',
      );
    // สร้างรายการก่อนเรียกผู้ให้บริการ เพื่อให้ webhook ตรวจยอดและอ้างอิงผู้ใช้ได้
    const topup = unwrap(
      await db()
        .from('wallet_gateway_topups')
        .insert({ ...data, user_id: a.userId })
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
