import { z } from 'zod';

import { AppError } from '../../common/http/http';

const BASE = 'https://api.feelfreepay.com';
const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_BYTES = 256 * 1024;

const transaction = z.object({
  referenceNo: z.string(),
  ffpReferenceNo: z.string().min(1).max(64),
  paymentType: z.string(),
  amount: z.union([z.number(), z.string()]),
  status: z.string(),
  currencyCode: z.union([z.string(), z.number()]).nullish(),
  resultCode: z.string().nullish(),
  merchantDefined1: z.string().nullish(),
  date: z.string().nullish(),
  time: z.string().nullish(),
});
const inquiry = z.object({
  resultCode: z.string(),
  txn: z.union([transaction, z.array(transaction)]).nullish(),
});

function gatewayError() {
  return new AppError(
    502,
    'feelfreepay_unavailable',
    'FeelFreePay ตอบกลับไม่สำเร็จ กรุณาลองอีกครั้ง',
  );
}

async function post(url: string, init: RequestInit) {
  try {
    const response = await fetch(url, {
      ...init,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok || !response.body) throw gatewayError();
    const chunks: Uint8Array[] = [];
    const reader = response.body.getReader();
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > MAX_BYTES) {
          await reader.cancel();
          throw gatewayError();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, length);
  } catch {
    throw gatewayError();
  }
}

export function feelFreePayAmount(value: number | string) {
  const [baht, satang = ''] = String(value).split('.');
  if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(String(value))) return null;
  return Number(baht) * 100 + Number(satang.padEnd(2, '0'));
}

export async function createFeelFreePayQr(args: {
  token: string;
  backgroundUrl: string;
  referenceNo: string;
  amountSatang: number;
  merchantReference?: string;
  sandbox?: boolean;
}) {
  const form = new FormData();
  form.set('token', args.token);
  form.set('backgroundUrl', args.backgroundUrl);
  form.set('referenceNo', args.referenceNo);
  form.set(
    'amount',
    `${Math.floor(args.amountSatang / 100)}.${String(args.amountSatang % 100).padStart(2, '0')}`,
  );
  if (args.merchantReference) form.set('merchantDefined1', args.merchantReference);
  const origin = args.sandbox ? 'https://api-test.feelfreepay.com' : BASE;
  const png = await post(`${origin}/ffp/gateway/qrcode`, { body: form });
  if (!png.subarray(0, PNG_HEADER.length).equals(PNG_HEADER))
    throw gatewayError();
  return `data:image/png;base64,${png.toString('base64')}`;
}

export async function queryFeelFreePay(referenceNo: string, secretKey: string, queryUrl = `${BASE}/v1/check_status_txn`) {
  const body = await post(queryUrl, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`,
    },
    body: JSON.stringify({ referenceNo }),
  });
  let response: z.infer<typeof inquiry>;
  try {
    response = inquiry.parse(JSON.parse(body.toString('utf8')));
  } catch {
    throw gatewayError();
  }
  if (response.resultCode === '02') return [];
  if (response.resultCode !== '00') throw gatewayError();
  return Array.isArray(response.txn)
    ? response.txn
    : response.txn
      ? [response.txn]
      : [];
}

export function matchesFeelFreePay(
  txn: z.infer<typeof transaction>,
  referenceNo: string,
  amountSatang: number,
) {
  return (
    txn.referenceNo === referenceNo &&
    txn.paymentType === 'Q' &&
    feelFreePayAmount(txn.amount) === amountSatang &&
    (txn.currencyCode == null || String(txn.currencyCode) === '764') &&
    (txn.resultCode == null || txn.resultCode === '00')
  );
}
