import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { acceptSlip } from '../../shared/payments';
import { getSlipVerifier } from '../../shared/payments/services/slip.service';
import { creditQrFields, qrProviders, reconcileCreditQr, type CreditQr } from './credit-qr';
import { sendTopupAlertsSoon } from './topup-alerts';

type BankTopup = { id: string; storage_path: string; amount_satang: number; receiver_accounts: string[]; created_at: string };

async function checkBank(row: BankTopup, verifier: NonNullable<ReturnType<typeof getSlipVerifier>>, maxAgeMinutes: number) {
  const file = await db().storage.from('payment-slips').download(row.storage_path);
  if (file.error || !file.data) throw new Error('bank_slip_unavailable');
  const result = await verifier.verify({ image: file.data, filename: row.storage_path.split('/').at(-1) ?? 'slip.jpg' });
  let reason = result.status === 'verified' ? null : result.reason;
  if (result.status === 'verified') {
    const slip = result.slip;
    const accepted = acceptSlip(slip, {
      expectedAmountSatang: row.amount_satang, receiverAccounts: row.receiver_accounts,
      orderCreatedAt: new Date(Date.parse(row.created_at) - 24 * 60 * 60_000 + 10 * 60_000), maxAgeMinutes,
    });
    if (accepted.ok) {
      const approved = await db().rpc('review_credit_topup', {
        p_id: row.id, p_approve: true, p_actor: null, p_note: `ตรวจยอดด้วย ${verifier.name}`,
        p_trans_ref: slip.transRef, p_verified_at: slip.transferredAt?.toISOString() ?? null,
      });
      if (!approved.error) return sendTopupAlertsSoon(); // แจ้งร้านทาง Telegram: เงินเข้ากระเป๋าแล้ว
      if (approved.error.code !== '23505') throw approved.error;
      reason = 'เลขธุรกรรมนี้ถูกใช้แล้ว';
    } else reason = accepted.reasons.join(' · ');
  }
  const { error } = await db().from('wallet_topups').update({ review_reason: reason }).eq('id', row.id).eq('status','pending');
  if (error) throw error;
}

export async function runCreditWorker() {
  const now = new Date();
  const cutoff = new Date(now.getTime() - 3 * 86400_000).toISOString();
  const due = `checked_at.is.null,checked_at.lt.${new Date(now.getTime() - 5 * 60_000).toISOString()}`;
  const clients = db();
  const [expired, cfg, qr] = await Promise.all([
    clients.from('wallet_gateway_topups').update({ status: 'expired' }).in('provider', qrProviders).eq('status','pending').lte('expires_at', now.toISOString()),
    clients.from('store_settings').select('value').eq('key','slip_verify').maybeSingle(),
    clients.from('wallet_gateway_topups').select(creditQrFields).in('provider', qrProviders).in('status', ['pending','expired'])
      .gte('created_at',cutoff).or(due).order('checked_at',{ascending:true,nullsFirst:true}).limit(8),
  ]);
  if (expired.error || cfg.error || qr.error) throw expired.error ?? cfg.error ?? qr.error;
  const options = cfg.data?.value as { auto_approve?: boolean; max_age_minutes?: number } | undefined;
  const verifier = options?.auto_approve === true ? getSlipVerifier() : null;
  const bank = verifier ? await clients.from('wallet_topups').select('id,storage_path,amount_satang,receiver_accounts,created_at')
    .eq('status','pending').not('storage_path','is',null).gte('created_at',cutoff).or(due).order('checked_at',{ascending:true,nullsFirst:true}).limit(8) : null;
  if (bank?.error) throw bank.error;
  const work = [
    ...((qr.data ?? []) as CreditQr[]).map(async (row) => {
      const claim = await clients.from('wallet_gateway_topups').update({ checked_at: now.toISOString() }).eq('id',row.id).or(due).select('id');
      if (claim.error) throw claim.error;
      if (claim.data?.length) await reconcileCreditQr(row);
    }),
    ...((bank?.data ?? []) as BankTopup[]).map(async (row) => {
      const claim = await clients.from('wallet_topups').update({ checked_at: now.toISOString() }).eq('status','pending').eq('id',row.id).or(due).select('id');
      if (claim.error) throw claim.error;
      if (claim.data?.length && verifier) await checkBank(row, verifier, options?.max_age_minutes ?? 1440);
    }),
  ];
  const results = await Promise.allSettled(work);
  const errors = results.filter((result) => result.status === 'rejected').length;
  if (errors) logger.warn('credit_worker.retry', { errors });
  return { checked: work.length, errors };
}
