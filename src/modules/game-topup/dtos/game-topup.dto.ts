import { z } from 'zod';

import { pricingRule, WEPAY_TYPES } from '../topup-pricing';

/** POST /game-topup/orders — สั่งเติมเกม/เติมมือถือ/ซื้อบัตร/จ่ายบิลทันที (จ่ายด้วยยอดเงินในกระเป๋า ไม่ผ่านตะกร้า)
 *  player_uid: เกม = UID · มือถือ = เบอร์ 10 หลัก · บัตร = ไม่ต้องส่ง (service ใส่ 'CARD' ให้) */
export const gameTopupOrderInput = z.object({
  variant_id: z.uuid(),
  player_uid: z.string().trim().max(60).optional(),
  player_server: z.string().trim().max(60).optional(),
  coupon_code: z.string().trim().max(40).optional(),
  // จ่ายบิลเท่านั้น: ยอดบิล (บาท ทศนิยม 2 ตำแหน่ง) + เลขอ้างอิงตามช่องที่บิลกำหนด (player_uid ไม่ใช้)
  bill_amount: z.number().positive().max(100_000).multipleOf(0.01).optional(),
  bill_ref1: z.string().trim().max(40).optional(),
  bill_ref2: z.string().trim().max(40).optional(),
  bill_ref3: z.string().trim().max(40).optional(),
  // ป้องกันกดซ้ำ/เน็ตหลุดแล้วส่งใหม่ → ได้คำสั่งซื้อเดิม ไม่ตัดเงินซ้ำ
  idempotency_key: z.string().min(8).max(100),
});

const companyId = z.string().regex(/^[A-Z0-9-]{1,30}$/, 'รหัสค่ายไม่ถูกต้อง');

/** POST /admin/game-topup/import — นำค่ายจาก wePAY มาเป็นสินค้า (ซ้ำ = อัปเดตแพ็กเกจ/ราคา) */
export const gameTopupImportInput = z.object({
  type: z.enum(WEPAY_TYPES).default('gtopup'),
  company_id: companyId,
  category_id: z.uuid().optional(), // ต้องมีเมื่อนำเข้าครั้งแรก
  // ส่ง = ตั้งกำไร % เฉพาะค่ายนี้ (บันทึกเป็นกฎรายค่ายใน topup_pricing) · ไม่ส่ง = ใช้กฎของประเภท
  markup_percent: z.number().min(0).max(300).optional(),
  // ไม่ระบุยอด = นำเข้าทุกแพ็กเกจที่ผู้ให้บริการส่งมา
  amounts: z.array(z.number().positive()).min(1).max(1000).optional(),
  status: z.enum(['draft', 'active']).default('draft'),
});

/** PUT /admin/game-topup/pricing — ตั้งกฎกำไร ทั้งประเภท (company_id "*") หรือรายค่าย · reset = ลบกฎรายค่าย */
export const topupPricingInput = z.union([
  pricingRule.extend({
    type: z.enum(WEPAY_TYPES),
    company_id: z.union([z.literal('*'), companyId]),
  }),
  z.object({
    type: z.enum(WEPAY_TYPES),
    company_id: companyId,
    reset: z.literal(true),
  }),
]);

/** PUT /admin/game-topup/rates — แอดมินกรอกส่วนลด wePAY เอง (สำรองเมื่อ wePAY ไม่คืนค่า) · null = กลับไปใช้ค่าที่ซิงก์ */
export const topupRateInput = z.object({
  type: z.enum(WEPAY_TYPES),
  company_id: companyId,
  discount_percent: z.number().min(0).max(50).nullable(),
});

/** POST /admin/game-topup/jobs/:item — แอดมินจัดการงานที่ค้างตรวจ */
export const gameTopupJobAction = z
  .object({
    action: z.enum(['retry', 'succeed', 'refund']),
    note: z.string().trim().max(300).optional(),
  })
  .refine((v) => v.action === 'retry' || (v.note?.length ?? 0) >= 3, {
    message: 'กรุณาระบุหมายเหตุ (เช่น ตรวจในเกม/ใน wePAY แล้ว)',
    path: ['note'],
  });

export type GameTopupOrderInput = z.infer<typeof gameTopupOrderInput>;
export type GameTopupImportInput = z.input<typeof gameTopupImportInput>;
export type TopupPricingInput = z.input<typeof topupPricingInput>;
export type TopupRateInput = z.input<typeof topupRateInput>;
