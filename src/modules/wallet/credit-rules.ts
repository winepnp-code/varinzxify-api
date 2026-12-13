import { z } from 'zod';

import { errors } from '../../common/http/http';

const satang = z.number().int().min(2000).max(10_000_000);
const bps = z.number().int().min(0).max(9999);
export const creditRules = z.object({
  min_satang: satang.default(2000),
  max_satang: satang.default(10_000_000),
  presets: z.array(satang).min(1).max(8).default([5000, 10000, 20000, 50000]),
  bank_fee_bps: bps.default(0),
  qr_fee_bps: bps.default(0),
  gift_fee_bps: bps.default(290),
  qr_provider: z.enum(['omise', 'feelfreepay', 'feelfreepay_sandbox']).default('omise'),
  receiver_name: z.string().trim().max(80).default(''),
}).refine((r) => r.min_satang <= r.max_satang && r.presets.every((n) => n >= r.min_satang && n <= r.max_satang) && new Set(r.presets).size === r.presets.length,
  'ยอดแนะนำต้องไม่ซ้ำ และอยู่ระหว่างยอดต่ำสุดกับยอดสูงสุด');

export type CreditRules = z.infer<typeof creditRules>;

// จำกัดเฉพาะการเติมเครดิต เปิดช่องทางอื่นคืนได้จากค่าตั้งของ API
export function walletTopupQrOnly() {
  return process.env.WALLET_TOPUP_QR_ONLY !== 'false';
}

export function creditQuote(rules: CreditRules, method: 'bank' | 'promptpay' | 'gift', amount: number) {
  if (!Number.isSafeInteger(amount) || amount < rules.min_satang || amount > rules.max_satang)
    throw errors.badRequest('ยอดเติมเงินอยู่นอกช่วงที่ร้านกำหนด');
  const fee_bps = method === 'bank' ? rules.bank_fee_bps : method === 'gift' ? rules.gift_fee_bps : rules.qr_fee_bps;
  const fee_satang = Math.floor((amount * fee_bps + 5000) / 10000);
  if (fee_satang >= amount) throw errors.badRequest('ยอดสุทธิต้องมากกว่าศูนย์');
  return { amount_satang: amount, fee_bps, fee_satang, net_satang: amount - fee_satang };
}
