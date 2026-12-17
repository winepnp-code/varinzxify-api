import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { AppError, errors, unwrap } from '../../common/http/http';
import { env } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { sendRentalReminder } from '../../shared/mail/email.service';
import {
  createFeelFreePayQr,
  queryFeelFreePay,
  matchesFeelFreePay,
  feelFreePayAmount,
} from '../payments/feelfreepay.client';

export function controlOnly() {
  if (process.env.RENTAL_CONTROL !== 'true' || process.env.RENTAL_TENANT)
    throw errors.notFound();
}

function gateway() {
  controlOnly();
  const token = process.env.RENTAL_FFP_TOKEN,
    key = process.env.RENTAL_FFP_QUERY_KEY;
  const mode = process.env.RENTAL_FFP_MODE;
  if (
    !token ||
    !key ||
    !['sandbox', 'live'].includes(mode ?? '') ||
    !env().API_URL.startsWith('https://')
  )
    throw new AppError(503, 'rental_closed', 'ระบบเช่ายังไม่เปิดรับชำระเงิน');
  return { token, key, sandbox: mode === 'sandbox' };
}

export async function requireReady() {
  gateway();
  const { data, error } = await db()
    .from('rental_worker')
    .select('seen_at')
    .gt('seen_at', new Date(Date.now() - 180000).toISOString())
    .maybeSingle();
  if (error || !data)
    throw new AppError(503, 'worker_offline', 'ระบบเปิดร้านยังไม่พร้อม');
}

type Payment = {
  reference: string;
  created_at: string;
  provider_id: string | null;
  rental_bills: {
    id: string;
    state: string;
    amount_satang: number;
    owner_id: string;
    created_at: string;
    kind: string;
  };
};
async function lookup(reference: string) {
  const { data, error } = await db()
    .from('rental_payments')
    .select(
      'reference,created_at,provider_id,rental_bills!inner(id,state,amount_satang,owner_id,created_at,kind)',
    )
    .eq('reference', reference)
    .maybeSingle();
  if (error) throw error;
  return data as unknown as Payment | null;
}
export async function createQr(owner: string, bill: string) {
  await requireReady();
  const config = gateway();
  const ref = '7' + String(randomInt(100000000000000)).padStart(14, '0');
  const reference = unwrap(
    await db().rpc('rental_qr', { p_owner: owner, p_bill: bill, p_ref: ref }),
    'บิลที่เปิดอยู่',
  ) as string;
  const payment = unwrap(
    await db()
      .from('rental_payments')
      .select(
        'qr_url,created_at,rental_bills!inner(amount_satang,kind,created_at)',
      )
      .eq('reference', reference)
      .single(),
  ) as unknown as Payment & { qr_url: string | null };
  const b = payment.rental_bills;
  const expires = new Date(
    Date.parse(b.kind === 'start' ? b.created_at : payment.created_at) +
      1800000,
  ).toISOString();
  if (payment.qr_url) return { reference, qr: payment.qr_url, expires };
  if (reference !== ref)
    throw errors.conflict('pending_qr', 'กำลังออก QR กรุณาลองอีกครั้ง');
  try {
    const qr = await createFeelFreePayQr({
      token: config.token,
      sandbox: config.sandbox,
      backgroundUrl: new URL('/api/webhooks/rental', env().API_URL).href,
      referenceNo: reference,
      amountSatang: b.amount_satang,
      merchantReference: bill,
    });
    const { error } = await db()
      .from('rental_payments')
      .update({ qr_url: qr })
      .eq('reference', reference);
    if (error) throw error;
    return { reference, qr, expires };
  } catch (error) {
    // หากไม่มี QR ส่งให้ผู้เช่า ยังเก็บเลขอ้างอิงไว้เพื่อตรวจเงินมาช้า
    await db()
      .from('rental_payments')
      .update({ created_at: new Date(Date.now() - 1800001).toISOString() })
      .eq('reference', reference)
      .is('qr_url', null);
    throw error;
  }
}
type Txn = Awaited<ReturnType<typeof queryFeelFreePay>>[number];
export function validTxn(tx: Txn, ref: string, bill: string, amount: number) {
  return (
    tx.merchantDefined1 === bill &&
    String(tx.currencyCode) === '764' &&
    matchesFeelFreePay(tx, ref, amount)
  );
}
async function inquire(p: Payment, provider?: string) {
  const { sandbox, key } = gateway();
  const txs = await queryFeelFreePay(
    p.reference,
    key,
    sandbox
      ? 'https://api-test.feelfreepay.com/v1/check_status_txn'
      : undefined,
  );
  const b = p.rental_bills;
  return txs.filter(
    (t) =>
      (!provider || provider === t.ffpReferenceNo) &&
      validTxn(t, p.reference, b.id, b.amount_satang),
  );
}
export async function reconcile(
  reference: string,
  owner?: string,
  provider?: string,
) {
  controlOnly();
  const p = await lookup(reference);
  if (!p || (owner && p.rental_bills.owner_id !== owner))
    throw errors.notFound();
  if (p.provider_id) return { paid: p.rental_bills.state === 'paid' };
  const tx = (await inquire(p, provider)).find((t) => t.status === 'S');
  if (!tx) return { paid: false };
  const paid = unwrap(
    await db().rpc('rental_settle', {
      p_bill: p.rental_bills.id,
      p_reference: reference,
      p_external: tx.ffpReferenceNo,
      p_amount: p.rental_bills.amount_satang,
    }),
  );
  return { paid: paid === true };
}
const notice = z.object({
  referenceNo: z.string().regex(/^7\d{14}$/),
  ffpReferenceNo: z.string().min(1).max(64),
  amount: z.union([z.string(), z.number()]),
});
export async function rentalNotice(body: unknown, verify: boolean) {
  controlOnly();
  const { referenceNo, ffpReferenceNo, amount } = notice.parse(body);
  const reply = (resultCode: string) => ({
    referenceNo,
    ffpReferenceNo,
    resultCode,
  });
  const p = await lookup(referenceNo);
  if (!p) return reply('11');
  const b = p.rental_bills;
  if (feelFreePayAmount(amount) !== b.amount_satang) return reply('14');
  if (!verify) {
    if (z.object({ resultCode: z.literal('00') }).safeParse(body).success)
      await reconcile(referenceNo, undefined, ffpReferenceNo);
    return { ok: true };
  }
  if (p.provider_id || b.state === 'paid') return reply('21');
  if (
    b.state !== 'open' ||
    Date.parse(b.kind === 'start' ? b.created_at : p.created_at) + 1800000 <=
      Date.now()
  )
    return reply('22');
  const tx = (await inquire(p, ffpReferenceNo))[0];
  if (!tx) return reply('12');
  return reply(
    tx.status === 'S' ? '21' : ['G', 'A'].includes(tx.status) ? '00' : '90',
  );
}

export async function rentalCycle() {
  controlOnly();
  const now = new Date();
  const rows = unwrap(
    await db()
      .from('rental_payments')
      .select('reference,created_at')
      .is('provider_id', null)
      .lte('check_after', now.toISOString())
      .gte('created_at', new Date(now.getTime() - 86400000).toISOString())
      .order('check_after')
      .limit(12),
  );
  const checks = await Promise.allSettled(
    rows.map(async (p) => {
      const delay =
        now.getTime() - Date.parse(p.created_at) > 1800000 ? 900000 : 60000;
      const lock = await db()
        .from('rental_payments')
        .update({ check_after: new Date(now.getTime() + delay).toISOString() })
        .eq('reference', p.reference)
        .lte('check_after', now.toISOString())
        .select('reference');
      if (lock.error) throw lock.error;
      if (lock.data.length) await reconcile(p.reference);
    }),
  );
  const { error } = await db().rpc('rental_cycle');
  if (error) throw error;
  const notices = unwrap(
    await db()
      .from('rental_notices')
      .select(
        'bill_id,days,rental_bills!inner(owner_id,due_at,amount_satang,state,rental_stores!inner(slug))',
      )
      .is('sent_at', null)
      .lte('retry_at', now.toISOString())
      .eq('rental_bills.state', 'open')
      .order('days')
      .limit(20),
  ) as unknown as {
    bill_id: string;
    days: number;
    rental_bills: {
      owner_id: string;
      due_at: string;
      amount_satang: number;
      rental_stores: { slug: string };
    };
  }[];
  const sent = await Promise.allSettled(
    notices.map(async (n) => {
      const lock = unwrap(
        await db()
          .from('rental_notices')
          .update({ retry_at: new Date(now.getTime() + 300000).toISOString() })
          .eq('bill_id', n.bill_id)
          .eq('days', n.days)
          .is('sent_at', null)
          .lte('retry_at', now.toISOString())
          .select('bill_id'),
      );
      if (!lock.length) return;
      const b = n.rental_bills;
      const days = Math.ceil((Date.parse(b.due_at) - Date.now()) / 86400000);
      if (n.days === (days <= 0 ? 0 : days <= 3 ? 3 : 7)) {
        const email = (await db().auth.admin.getUserById(b.owner_id)).data.user
          ?.email;
        if (
          !email ||
          !(await sendRentalReminder(
            email,
            b.rental_stores.slug,
            b.due_at,
            b.amount_satang,
            n.bill_id + '/' + n.days,
          ))
        )
          throw new Error('mail');
      }
      const result = await db()
        .from('rental_notices')
        .update({ sent_at: now.toISOString() })
        .eq('bill_id', n.bill_id)
        .eq('days', n.days);
      if (result.error) throw result.error;
    }),
  );
  return {
    checked: checks.length,
    notices: sent.length,
    errors: [...checks, ...sent].filter((r) => r.status === 'rejected').length,
  };
}
