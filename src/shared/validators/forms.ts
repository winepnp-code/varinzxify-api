import { z } from 'zod';

/**
 * Request schemas shared by the web forms (client-side validation) and the API (server-side validation).
 * Pure Zod only: no database, no secrets. The API always re-validates; the browser copy is just for UX.
 */

/* ---------- orders ---------- */
export const checkoutInput = z.object({
  email: z.email('กรุณากรอกอีเมลที่ใช้รับสินค้า').max(200),
  payment_method: z.enum(['promptpay', 'truemoney', 'bank_transfer', 'wallet']),
  coupon_code: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((v) => v || undefined),
  /** UUID ที่ฟอร์มสร้างครั้งเดียว — กดยืนยันซ้ำได้คำสั่งซื้อเดิม */
  idempotency_key: z.uuid(),
  accept_terms: z.literal(true, { error: 'กรุณายอมรับเงื่อนไขการใช้บริการ' }),
});

export const orderLookup = z.object({
  order_no: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^KO\d{6}[0-9A-F]{6}$/, 'รูปแบบเลขคำสั่งซื้อไม่ถูกต้อง'),
  email: z.email('อีเมลไม่ถูกต้อง'),
});

/* ---------- support ---------- */
export const ticketInput = z
  .object({
    type: z.enum(['support', 'warranty']),
    order_id: z.uuid().optional(),
    // ตัวเลือก "เลือกรายการ" ส่งค่าว่าง → ถือว่ายังไม่เลือก (ให้ข้อความไทยใน refine ด้านล่างแสดงแทน "Invalid UUID")
    order_item_id: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.uuid('รายการไม่ถูกต้อง').optional(),
    ),
    subject: z
      .string()
      .trim()
      .min(3, 'กรุณาใส่หัวข้ออย่างน้อย 3 ตัวอักษร')
      .max(160),
    body: z.string().trim().min(10, 'กรุณาอธิบายปัญหาอย่างน้อย 10 ตัวอักษร').max(4000),
    attachment_path: z.string().max(200).optional(),
  })
  .refine((v) => v.type !== 'warranty' || v.order_item_id, {
    message: 'กรุณาเลือกรายการที่ต้องการเคลม',
    path: ['order_item_id'],
  });

/* ---------- tax invoices ---------- */
/** ตรวจเลขประจำตัวผู้เสียภาษี/เลขบัตรประชาชน 13 หลักด้วย checksum (ตรงกับฟังก์ชันในฐานข้อมูล) */
export function isValidThaiTaxId(id: string): boolean {
  if (!/^\d{13}$/.test(id)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(id[i]) * (13 - i);
  return (11 - (sum % 11)) % 10 === Number(id[12]);
}

/**
 * ข้อมูลผู้ขอใบกำกับภาษี (ใช้ทั้งฟอร์มหน้าเว็บและ API)
 *   บุคคลธรรมดา/นิติบุคคล · สำนักงานใหญ่หรือสาขา (สาขาต้องมีเลข 5 หลัก เช่น 00001)
 *   API: modules/invoices/tax.service.ts · หน้าเว็บ: components/features/account/tax-request-form.tsx
 */
const taxBuyerBase = z.object({
  buyer_type: z.enum(['person', 'company']),
  buyer_name: z.string().trim().min(2, 'กรุณากรอกชื่อ–นามสกุล หรือชื่อบริษัท').max(200),
  buyer_tax_id: z
    .string()
    .trim()
    .transform((s) => s.replace(/[\s-]/g, ''))
    .refine(isValidThaiTaxId, 'เลขประจำตัวผู้เสียภาษีไม่ถูกต้อง'),
  branch_type: z.enum(['head', 'branch']).default('head'),
  branch_no: z
    .string()
    .trim()
    .nullish()
    .transform((v) => (v ? v : null)),
  buyer_address: z.string().trim().min(10, 'กรุณากรอกที่อยู่ให้ครบ').max(500),
  email: z.email('อีเมลไม่ถูกต้อง'),
  phone: z
    .string()
    .trim()
    .nullish()
    .transform((v) => (v ? v.replace(/[\s-]/g, '') : null))
    .refine((v) => v === null || /^[0-9+]{9,15}$/.test(v), 'เบอร์โทรศัพท์ไม่ถูกต้อง'),
});

const branchCheck = (
  v: { branch_type: string; branch_no: string | null },
  ctx: z.RefinementCtx,
) => {
  if (v.branch_type === 'branch' && !/^\d{5}$/.test(v.branch_no ?? ''))
    ctx.addIssue({
      code: 'custom',
      path: ['branch_no'],
      message: 'กรอกเลขสาขา 5 หลัก เช่น 00001',
    });
};

/** ข้อมูลภาษีที่บันทึกไว้ใช้ครั้งถัดไป (ตาราง tax_profiles) */
export const taxProfileInput = taxBuyerBase.superRefine(branchCheck);

/** ส่งคำขอใบกำกับภาษีจากรายการเติมเงิน (ตาราง tax_requests) */
export const taxRequestInput = taxBuyerBase
  .extend({
    topup_id: z.uuid(),
    note: z
      .string()
      .trim()
      .max(500)
      .nullish()
      .transform((v) => (v ? v : null)),
    save_profile: z.boolean().default(false),
  })
  .superRefine(branchCheck);
export type TaxRequestInput = z.input<typeof taxRequestInput>;
