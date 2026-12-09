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
    order_item_id: z.uuid().optional(),
    subject: z.string().trim().min(3).max(160),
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

export const taxInvoiceRequest = z.object({
  order_id: z.uuid(),
  buyer_name: z.string().trim().min(2, 'กรุณากรอกชื่อบุคคล/นิติบุคคล').max(200),
  buyer_tax_id: z
    .string()
    .trim()
    .transform((s) => s.replace(/[\s-]/g, ''))
    .refine(isValidThaiTaxId, 'เลขประจำตัวผู้เสียภาษีไม่ถูกต้อง'),
  buyer_branch: z.string().trim().max(60).default('สำนักงานใหญ่'),
  buyer_address: z.string().trim().min(10, 'กรุณากรอกที่อยู่ให้ครบ').max(500),
  email: z.email('อีเมลไม่ถูกต้อง'),
});
export type TaxInvoiceRequest = z.input<typeof taxInvoiceRequest>;
