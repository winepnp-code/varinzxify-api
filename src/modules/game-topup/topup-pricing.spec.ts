import { describe, expect, it } from 'vitest';

import {
  agentPrice,
  costSatang,
  DEFAULT_RULES,
  type PricingRule,
  ruleFor,
  salePrice,
} from './topup-pricing';

// เทสต์สูตรราคาขาย/ทุน/กำไร (topup-pricing.ts) — ใช้ทั้งตอนนำเข้า ซิงก์ราคา และตัวอย่างในหลังบ้าน
const rule = (r: Partial<PricingRule>): PricingRule => ({
  mode: 'cost_plus',
  markup_percent: 0,
  markup_baht: 0,
  round: 'none',
  cap_at_face: false,
  ...r,
});

describe('topup pricing', () => {
  it('มือถือค่าเริ่มต้น: ปลีก = หน้าบัตร + 2 บาท · ตัวแทน = ทุน + 1 บาท', () => {
    const r = DEFAULT_RULES.mtopup;
    const p = salePrice(100, 3, r);
    expect(p).toEqual({ sale_satang: 10200, cost_satang: 9700, profit_satang: 500 });
    expect(agentPrice(p.sale_satang, p.cost_satang, r)).toBe(9800);
  });

  it('ราคาตัวแทน: ทุน + กำไรตัวแทน ไม่เกินราคาปลีก ไม่ต่ำกว่าทุน · ไม่ตั้ง = null', () => {
    expect(agentPrice(10200, 9700, rule({}))).toBeNull();
    expect(agentPrice(10200, 9700, rule({ agent_markup_percent: 1 }))).toBe(9797);
    expect(agentPrice(10200, 9700, rule({ agent_markup_baht: 1 }))).toBe(9800);
    expect(agentPrice(10200, 9700, rule({ agent_markup_percent: 0 }))).toBe(9700);
    expect(agentPrice(10200, 9700, rule({ agent_markup_percent: 50 }))).toBe(10200);
  });

  it('ทุนจริง = ราคาหน้าบัตร − ส่วนลด wePAY (สตางค์ปัดปกติ, ส่วนลดเกินช่วงถูกจำกัด)', () => {
    expect(costSatang(10, 3.5)).toBe(965);
    expect(costSatang(90.02, 0)).toBe(9002);
    expect(costSatang(100, -5)).toBe(10000);
    expect(costSatang(100, 150)).toBe(0);
  });

  it('cost_plus: ทุน + % + บาท ปัดสตางค์ขึ้น (ตรงกับราคาเติมเกมเดิม)', () => {
    const r = rule({ markup_percent: 5 });
    expect(salePrice(10, 0, r)).toEqual({
      sale_satang: 1050,
      cost_satang: 1000,
      profit_satang: 50,
    });
    expect(salePrice(90.02, 0, r).sale_satang).toBe(9453);
    expect(salePrice(10, 3.5, r)).toEqual({
      sale_satang: 1014,
      cost_satang: 965,
      profit_satang: 49,
    });
    expect(
      salePrice(100, 0, rule({ markup_percent: 0, markup_baht: 2 })).sale_satang,
    ).toBe(10200);
  });

  it('face_plus: ขายราคาหน้าบัตร ร้านได้ส่วนลด wePAY เป็นกำไร · cap_at_face ไม่ให้เกินหน้าบัตร', () => {
    expect(salePrice(100, 3, DEFAULT_RULES.cashcard)).toEqual({
      sale_satang: 10000,
      cost_satang: 9700,
      profit_satang: 300,
    });
    const fee = rule({ mode: 'face_plus', markup_baht: 2 });
    expect(salePrice(100, 3, fee).sale_satang).toBe(10200);
    expect(salePrice(100, 3, { ...fee, cap_at_face: true }).sale_satang).toBe(
      10000,
    );
  });

  it('ปัดเศษเป็นบาท / ทีละ 5 บาท และไม่ต่ำกว่าทุนเสมอ', () => {
    expect(
      salePrice(10, 3.5, rule({ markup_percent: 5, round: 'baht' })).sale_satang,
    ).toBe(1100);
    expect(
      salePrice(103, 0, rule({ markup_percent: 10, round: 'five' })).sale_satang,
    ).toBe(11500);
    expect(salePrice(0.004, 0, rule({})).sale_satang).toBe(1); // อย่างน้อย 1 สตางค์
  });

  it('กฎรายค่ายชนะกฎทั้งประเภท · ไม่มีแถว = ค่าเริ่มต้น', () => {
    const rows = [
      { type: 'mtopup' as const, company_id: '*', ...rule({ markup_percent: 1 }) },
      {
        type: 'mtopup' as const,
        company_id: 'TRMV',
        ...rule({ markup_percent: 2 }),
      },
    ];
    expect(ruleFor(rows, 'mtopup', 'TRMV').markup_percent).toBe(2);
    expect(ruleFor(rows, 'mtopup', 'AIS').markup_percent).toBe(1);
    expect(ruleFor(rows, 'cashcard', 'TMN')).toEqual(DEFAULT_RULES.cashcard);
  });
});
