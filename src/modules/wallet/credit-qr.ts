import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';

import { AppError, errors, unwrap } from '../../common/http/http';
import { env } from '../../config/env.validation';
import { isLocalSupabase } from '../../database/supabase-admin';
import { db } from '../../database/supabase.service';
import { createFeelFreePayQr, feelFreePayAmount, queryFeelFreePay } from '../payments/feelfreepay.client';
import { feelFreePayQueryKey, feelFreePayWalletConfig } from '../payments/feelfreepay.config';
import type { CreditRules } from './credit-rules';
import { sendTopupAlertsSoon } from './topup-alerts';

export const qrProviders = ['feelfreepay', 'feelfreepay_sandbox'] as const;
type Provider = (typeof qrProviders)[number];
export type CreditQr = {
  id: string; amount_satang: number; fee_bps: number; fee_satang: number; method: 'promptpay';
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'reconcile';
  provider: Provider; provider_charge_id: string; qr_url: string | null; receiver_name: string;
  expires_at: string; created_at: string; checked_at: string | null;
};
export const creditQrFields = 'id, amount_satang, fee_bps, fee_satang, method, status, provider, provider_charge_id, qr_url, receiver_name, expires_at, created_at, checked_at';

function sandboxCredentials() {
  const queryUrl = process.env.FEELFREEPAY_UAT_QUERY_URL;
  const token = process.env.FEELFREEPAY_UAT_TOKEN;
  const secret = process.env.FEELFREEPAY_UAT_QUERY_KEY;
  const url = queryUrl && URL.parse(queryUrl);
  if (!isLocalSupabase() || !url || url.origin !== 'https://api-test.feelfreepay.com' || url.username || url.password || !token || !secret) return null;
  return { queryUrl, token, secret, backgroundUrl: `${env().API_URL.replace(/\/+$/, '')}/api/webhooks/feelfreepay` };
}

async function credentials(provider: Provider) {
  return provider === 'feelfreepay_sandbox' ? sandboxCredentials() : feelFreePayWalletConfig();
}

export async function creditQrReady(rules: CreditRules) {
  return Boolean(rules.receiver_name && rules.qr_provider !== 'omise' && await credentials(rules.qr_provider));
}

export function creditQrView(row: CreditQr) {
  const status = row.status === 'pending' && Date.parse(row.expires_at) <= Date.now() ? 'expired' : row.status;
  return {
    id: row.id, method: row.method, status, amount_satang: row.amount_satang, fee_bps: row.fee_bps,
    fee_satang: row.fee_satang, net_satang: row.amount_satang - row.fee_satang, receiver_name: row.receiver_name,
    reference_no: row.provider_charge_id, expires_at: row.expires_at, qr_url: status === 'pending' ? row.qr_url : null,
    authorize_uri: null, sandbox: row.provider === 'feelfreepay_sandbox',
  };
}

export async function createCreditQr(userId: string, provider: Provider, rules: CreditRules, fee: {
  amount_satang: number; fee_bps: number; fee_satang: number;
}, requestId?: string) {
  const config = await credentials(provider);
  if (!config || !rules.receiver_name) throw errors.badRequest('ยังตั้งค่า PromptPay สำหรับเติมเครดิตไม่ครบ');
  const id = randomUUID();
  const referenceNo = `9${String(randomInt(100_000_000_000_000)).padStart(14, '0')}`;
  const expires_at = new Date(Date.now() + 15 * 60_000).toISOString();
  const qr_url = await createFeelFreePayQr({ ...config, referenceNo, merchantReference: id, amountSatang: fee.amount_satang, sandbox: provider === 'feelfreepay_sandbox' });
  const created = await db().from('wallet_gateway_topups').insert({
    id, user_id: userId, request_id: requestId, ...fee, method: 'promptpay', provider, provider_charge_id: referenceNo,
    receiver_name: rules.receiver_name, expires_at, qr_url,
  }).select(creditQrFields).single();
  if (created.error?.code === '23505' && requestId) {
    const winner = unwrap(await db().from('wallet_gateway_topups').select(creditQrFields)
      .eq('user_id', userId).eq('request_id', requestId).maybeSingle()) as CreditQr;
    if (winner.amount_satang !== fee.amount_satang || winner.method !== 'promptpay' || !qrProviders.includes(winner.provider))
      throw errors.conflict('topup_request_conflict', 'ยอดหรือช่องทางของรายการเดิมไม่ตรง');
    return creditQrView(winner);
  }
  return creditQrView(unwrap(created) as CreditQr);
}

function providerTime(date?: string | null, time?: string | null) {
  if (!date || !time || !/^\d{8}$/.test(date) || !/^\d{6}$/.test(time)) return null;
  const stamp = `T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}+07:00`;
  const dates = [`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`,
    `${date.slice(4)}-${date.slice(2, 4)}-${date.slice(0, 2)}`];
  const candidates = dates.map((day) => Date.parse(day + stamp)).filter(Number.isFinite);
  const nearest = candidates.sort((a, b) => Math.abs(a - Date.now()) - Math.abs(b - Date.now()))[0];
  return nearest === undefined ? null : new Date(nearest).toISOString();
}

async function providerTransactions(row: CreditQr) {
  if (row.provider === 'feelfreepay_sandbox') {
    const config = sandboxCredentials();
    if (!config) throw errors.badRequest('ยังไม่ได้ตั้งค่า FeelFreePay UAT');
    return queryFeelFreePay(row.provider_charge_id, config.secret, config.queryUrl);
  }
  return queryFeelFreePay(row.provider_charge_id, await feelFreePayQueryKey());
}

export async function reconcileCreditQr(row: CreditQr, external?: string) {
  if (row.status !== 'pending' && row.status !== 'expired') return row;
  const rows = await providerTransactions(row);
  const settled = rows.filter((txn) => txn.referenceNo === row.provider_charge_id && txn.status === 'S' && (txn.resultCode == null || txn.resultCode === '00'));
  const txn = external ? settled.find((entry) => entry.ffpReferenceNo === external) : settled[0];
  if (!txn) {
    const { error } = await db().from('wallet_gateway_topups').update({ checked_at: new Date().toISOString() }).eq('id', row.id);
    if (error) throw error;
    return row;
  }
  const amount = feelFreePayAmount(txn.amount);
  const paidAt = providerTime(txn.date, txn.time);
  const issue = new Set(settled.map((entry) => entry.ffpReferenceNo)).size > 1 ? 'multiple_transactions'
    : txn.paymentType !== 'Q' || txn.merchantDefined1 !== row.id || (txn.currencyCode != null && String(txn.currencyCode) !== '764') ? 'provider_evidence_mismatch'
    : paidAt && (Date.parse(paidAt) < Date.parse(row.created_at) - 60_000 || Date.parse(paidAt) > Date.now() + 60_000) ? 'invalid_payment_time' : null;
  const status = unwrap(await db().rpc('settle_credit_qr', {
    p_id: row.id, p_reference: row.provider_charge_id, p_external: txn.ffpReferenceNo, p_amount: amount,
    p_paid_at: paidAt, p_issue: issue,
  })) as CreditQr['status'];
  if (status === 'approved') sendTopupAlertsSoon(); // แจ้งร้านทาง Telegram: เงินเข้ากระเป๋าแล้ว
  return { ...row, status };
}

const providerNotice = z.object({ referenceNo: z.string().regex(/^9\d{14}$/), ffpReferenceNo: z.string().min(1).max(64), amount: z.union([z.string(), z.number()]) });
export function isCreditQrNotice(payload: unknown) {
  return typeof (payload as { referenceNo?: unknown } | null)?.referenceNo === 'string' && (payload as { referenceNo: string }).referenceNo.startsWith('9');
}

async function findNotice(referenceNo: string) {
  const { data, error } = await db().from('wallet_gateway_topups').select(creditQrFields)
    .eq('provider_charge_id', referenceNo).in('provider', qrProviders).maybeSingle();
  if (error) throw error;
  return data as CreditQr | null;
}

export async function verifyCreditQr(payload: unknown) {
  const { referenceNo, ffpReferenceNo, amount } = providerNotice.parse(payload);
  const result = (resultCode: string) => ({ resultCode, referenceNo, ffpReferenceNo });
  const row = await findNotice(referenceNo);
  if (!row) return result('11');
  if (feelFreePayAmount(amount) !== row.amount_satang) return result('14');
  if (row.status === 'approved') return result('21');
  if (row.status !== 'pending' || Date.parse(row.expires_at) <= Date.now()) return result('22');
  const txn = (await providerTransactions(row)).find((item) => item.referenceNo === referenceNo && item.ffpReferenceNo === ffpReferenceNo && item.merchantDefined1 === row.id && item.paymentType === 'Q');
  if (!txn) return result('12');
  if (feelFreePayAmount(txn.amount) !== row.amount_satang || (txn.currencyCode != null && String(txn.currencyCode) !== '764')) return result('14');
  return result(txn.status === 'S' ? '21' : ['G', 'A'].includes(txn.status) ? '00' : '90');
}

export async function confirmCreditQr(payload: unknown) {
  const notice = providerNotice.extend({ resultCode: z.literal('00') }).safeParse(payload);
  if (!notice.success) return;
  const row = await findNotice(notice.data.referenceNo);
  if (!row) return;
  const result = await reconcileCreditQr(row, notice.data.ffpReferenceNo);
  if (result.status === 'pending' || result.status === 'expired') throw new AppError(503, 'payment_not_settled', 'รอผลยืนยันการชำระเงิน');
}
