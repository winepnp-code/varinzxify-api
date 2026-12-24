/**
 * ราคาขาย = ทุนจาก wePAY + กำไรที่เจ้าของร้านตั้งเอง (ตาราง topup_pricing + wepay_rates)
 *
 *   ทุนจริง = ราคาหน้าบัตร × (1 − ส่วนลด wePAY%)   เช่น AIS 10 บาท ส่วนลด 3.5% → ทุน 9.65
 *   cost_plus  : ราคาขาย = ทุนจริง + กำไร% + กำไรบาท
 *   face_plus  : ราคาขาย = ราคาหน้าบัตร + ค่าบริการ% + ค่าบริการบาท (ร้านได้ส่วนลด wePAY เป็นกำไรด้วย)
 *   แล้วปัดเศษ (none / baht / five) → ไม่เกินราคาหน้าบัตรถ้าเปิด cap_at_face → ไม่ต่ำกว่าทุนเสมอ
 *
 * ใช้ที่: นำเข้า (game-topup.service.ts importGame), ซิงก์ราคา (wepay-sync.ts), ตัวอย่างในหลังบ้าน (pricing())
 */
import { z } from 'zod';

import { db } from '../../database/supabase.service';

// billpay = จ่ายบิล: ราคาแพ็กเกจ = ค่าบริการ (หน้าบัตร = ค่าธรรมเนียม wePAY) · ยอดบิลลูกค้ากรอกเองตอนสั่ง
export const WEPAY_TYPES = ['gtopup', 'mtopup', 'cashcard', 'billpay'] as const;
export type WepayType = (typeof WEPAY_TYPES)[number];

export const pricingRule = z.object({
  mode: z.enum(['cost_plus', 'face_plus']),
  markup_percent: z.number().min(0).max(300).default(0),
  markup_baht: z.number().min(0).max(10_000).default(0),
  round: z.enum(['none', 'baht', 'five']).default('none'),
  cap_at_face: z.boolean().default(false),
  // กำไรจากตัวแทน (บวกจากทุนจริง) · ว่างทั้งคู่ = ไม่มีราคาตัวแทน
  agent_markup_percent: z.number().min(0).max(300).nullable().optional(),
  agent_markup_baht: z.number().min(0).max(10_000).nullable().optional(),
});
export type PricingRule = z.infer<typeof pricingRule>;

/** กฎสำรองถ้าฐานข้อมูลยังไม่มีแถว (ตรงกับ seed ใน migration 20261219000100) */
export const DEFAULT_RULES: Record<WepayType, PricingRule> = {
  gtopup: {
    mode: 'cost_plus',
    markup_percent: 5,
    markup_baht: 0,
    round: 'none',
    cap_at_face: false,
  },
  // เติมเงินมือถือ: ปลีก = หน้าบัตร + 2 บาท · ตัวแทน = ทุน + 1 บาท (ตรงกับ migration 20270119000000)
  mtopup: {
    mode: 'face_plus',
    markup_percent: 0,
    markup_baht: 2,
    round: 'none',
    cap_at_face: false,
    agent_markup_baht: 1,
  },
  cashcard: {
    mode: 'face_plus',
    markup_percent: 0,
    markup_baht: 0,
    round: 'none',
    cap_at_face: true,
  },
  // จ่ายบิล: ค่าธรรมเนียม wePAY + ค่าบริการร้าน 10 บาท (ตรงกับ migration 20270108000100)
  billpay: {
    mode: 'face_plus',
    markup_percent: 0,
    markup_baht: 10,
    round: 'none',
    cap_at_face: false,
  },
};

/** ทุนจริง (สตางค์) จากราคาหน้าบัตร (บาท) และส่วนลด % */
export function costSatang(faceBaht: number, discountPercent: number) {
  const face = Math.round(faceBaht * 100);
  return Math.max(
    0,
    Math.round(
      (face * (100 - Math.min(100, Math.max(0, discountPercent)))) / 100,
    ),
  );
}

/** คำนวณราคาขายและทุน (สตางค์) */
export function salePrice(
  faceBaht: number,
  discountPercent: number,
  rule: PricingRule,
) {
  const face = Math.round(faceBaht * 100);
  const cost = costSatang(faceBaht, discountPercent);
  const base = rule.mode === 'cost_plus' ? cost : face;
  let price = Math.ceil(
    base + (base * rule.markup_percent) / 100 + rule.markup_baht * 100,
  );
  if (rule.round === 'baht') price = Math.ceil(price / 100) * 100;
  if (rule.round === 'five') price = Math.ceil(price / 500) * 500;
  if (rule.cap_at_face) price = Math.min(price, face);
  price = Math.max(price, cost, 1);
  return { sale_satang: price, cost_satang: cost, profit_satang: price - cost };
}

/**
 * ราคาตัวแทน (สตางค์) = ทุนจริง + กำไรตัวแทน · ไม่เกินราคาปลีก ไม่ต่ำกว่าทุน · null = ไม่ได้ตั้ง
 * → เก็บใน product_variants.reseller_price_satang แล้ว place_order ใช้ตัดเงินตัวแทน (topup_agent_price)
 */
export function agentPrice(
  saleSatang: number,
  cost: number,
  rule: PricingRule,
): number | null {
  if (rule.agent_markup_percent == null && rule.agent_markup_baht == null)
    return null;
  const price = Math.ceil(
    cost +
      (cost * (rule.agent_markup_percent ?? 0)) / 100 +
      (rule.agent_markup_baht ?? 0) * 100,
  );
  return Math.max(Math.min(price, saleSatang), cost, 1);
}

// ---------------------------------------------------------------------
// อ่านจากฐานข้อมูล
// ---------------------------------------------------------------------
type RuleRow = PricingRule & { type: WepayType; company_id: string };

export async function pricingRules() {
  const { data, error } = await db()
    .from('topup_pricing')
    .select(
      'type, company_id, mode, markup_percent, markup_baht, round, cap_at_face, agent_markup_percent, agent_markup_baht',
    );
  if (error) throw error;
  return ((data ?? []) as RuleRow[]).map((r) => ({
    ...r,
    markup_percent: Number(r.markup_percent),
    markup_baht: Number(r.markup_baht),
    agent_markup_percent:
      r.agent_markup_percent == null ? null : Number(r.agent_markup_percent),
    agent_markup_baht:
      r.agent_markup_baht == null ? null : Number(r.agent_markup_baht),
  }));
}

/** กฎของค่ายนี้ (รายค่ายชนะค่าเริ่มต้นของประเภท) */
export function ruleFor(
  rules: RuleRow[],
  type: WepayType,
  company: string,
): PricingRule {
  const own = rules.find((r) => r.type === type && r.company_id === company);
  const all = rules.find((r) => r.type === type && r.company_id === '*');
  const r = own ?? all;
  return r
    ? {
        mode: r.mode,
        markup_percent: r.markup_percent,
        markup_baht: r.markup_baht,
        round: r.round,
        cap_at_face: r.cap_at_face,
        agent_markup_percent: r.agent_markup_percent,
        agent_markup_baht: r.agent_markup_baht,
      }
    : DEFAULT_RULES[type];
}

export type RateRow = {
  type: WepayType;
  company_id: string;
  discount_percent: number;
  sof_min: number | null;
  sof_max: number | null;
  source: 'payee_info' | 'paid' | 'admin';
  synced_at: string;
};

export async function wepayRates(): Promise<RateRow[]> {
  const { data, error } = await db()
    .from('wepay_rates')
    .select(
      'type, company_id, discount_percent, sof_min, sof_max, source, synced_at',
    );
  if (error) throw error;
  return ((data ?? []) as RateRow[]).map((r) => ({
    ...r,
    discount_percent: Number(r.discount_percent),
  }));
}

export const discountFor = (
  rates: RateRow[],
  type: WepayType,
  company: string,
) =>
  rates.find((r) => r.type === type && r.company_id === company)
    ?.discount_percent ?? 0;

/** บันทึกส่วนลดที่เรียนรู้ใหม่ (ไม่ทับค่าที่แอดมินกรอกเอง) */
export async function learnRate(
  type: WepayType,
  company: string,
  values: {
    discount_percent: number;
    sof_min?: number | null;
    sof_max?: number | null;
    defined_amounts?: number[] | null;
  },
  source: 'payee_info' | 'paid',
) {
  const { data } = await db()
    .from('wepay_rates')
    .select('source')
    .eq('type', type)
    .eq('company_id', company)
    .maybeSingle();
  if ((data as { source: string } | null)?.source === 'admin') return false;
  await db()
    .from('wepay_rates')
    .upsert(
      {
        type,
        company_id: company,
        discount_percent: Math.round(values.discount_percent * 1000) / 1000,
        ...(values.sof_min !== undefined ? { sof_min: values.sof_min } : {}),
        ...(values.sof_max !== undefined ? { sof_max: values.sof_max } : {}),
        ...(values.defined_amounts !== undefined
          ? { defined_amounts: values.defined_amounts }
          : {}),
        source,
        synced_at: new Date().toISOString(),
      },
      { onConflict: 'type,company_id' },
    );
  return true;
}
