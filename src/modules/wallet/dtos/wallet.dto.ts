import { z } from 'zod';

/** สลิปเติมเงินอยู่ใน bucket payment-slips ใต้โฟลเดอร์ของผู้ใช้ */
export const topupSubmit = z.object({
  amount_satang: z
    .number()
    .int()
    .min(2000, 'เติมขั้นต่ำ 20 บาท')
    .max(10_000_000, 'เติมได้สูงสุด 100,000 บาทต่อครั้ง'),
  storage_path: z
    .string()
    // รองรับพาธแบบ timestamp สำหรับลิงก์ที่ออกก่อนเปลี่ยนเป็น UUID
    .regex(
      /^[0-9a-f-]{36}\/topup-(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(png|jpe?g|webp)$/i,
      'ไฟล์สลิปไม่ถูกต้อง',
    ),
  request_id: z.uuid().optional(),
  expected_fee_satang: z.number().int().nonnegative().optional(),
});

export const topupReview = z.object({
  topup_id: z.uuid(),
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(300).optional(),
  trans_ref: z.string().trim().regex(/^[\w-]{5,64}$/).optional(),
  transferred_at: z.iso.datetime({ offset: true }).optional(),
  verified_amount_satang: z.number().int().positive().optional(),
  receiver_account: z.string().trim().min(6).max(30).optional(),
});

export const giftTopupSubmit = z.object({
    expected_fee_satang: z.number().int().nonnegative().optional(),
    gift_url: z
      .string()
      .trim()
      .max(256)
      .regex(
        /^https:\/\/gift\.truemoney\.com\/campaign\/\?v=[A-Za-z0-9_-]{8,128}$/,
        'กรุณาใช้ลิงก์ซองจากแอป TrueMoney',
      ),
  });

/** หมายเหตุ ไม่บังคับ (เว้นว่างได้) */
const optionalNote = z
  .string()
  .trim()
  .max(300)
  .optional()
  .transform((v) => v || undefined);
const MAX_SATANG = 10_000_000; // ฿100,000 ต่อครั้ง

/**
 * แอดมินปรับยอดเงินลูกค้า (หน้า /admin/customers/[id]) รับได้ 2 แบบ:
 * 1) เพิ่ม/หักเป็นส่วนต่าง: delta_satang (+ kind adjust | refund) — แบบเดิม
 * 2) ตั้งยอดใหม่: set_satang + expected_satang (ยอดที่แอดมินเห็นตอนเปิดหน้า) + credit (นับเป็นคืนเครดิต)
 *    → RPC wallet_set คำนวณส่วนต่างเอง และไม่ตั้งทับถ้ายอดจริงเปลี่ยนไปแล้ว
 * kind/credit refund → wallet_transactions.reason = refund (ประวัติขึ้น "คืนเครดิต")
 */
export const balanceAdjust = z.union([
  z
    .object({
      set_satang: z
        .number()
        .int()
        .min(0, 'ยอดเงินติดลบไม่ได้')
        .max(MAX_SATANG * 10),
      expected_satang: z.number().int().min(0),
      credit: z.boolean().default(false),
      note: optionalNote,
    })
    .refine((d) => Math.abs(d.set_satang - d.expected_satang) <= MAX_SATANG, {
      message: 'ปรับได้ไม่เกิน ฿100,000 ต่อครั้ง',
      path: ['set_satang'],
    }),
  z
    .object({
      delta_satang: z
        .number()
        .int()
        .refine((v) => v !== 0 && Math.abs(v) <= MAX_SATANG, 'จำนวนเงินไม่ถูกต้อง'),
      kind: z.enum(['adjust', 'refund']).default('adjust'),
      note: optionalNote,
    })
    .refine((d) => d.kind !== 'refund' || d.delta_satang > 0, {
      message: 'คืนเครดิตต้องเป็นยอดบวก',
      path: ['delta_satang'],
    }),
]);
