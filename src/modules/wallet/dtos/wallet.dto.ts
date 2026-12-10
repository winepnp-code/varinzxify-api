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
    .regex(/^[0-9a-f-]{36}\/topup-\d+\.(png|jpe?g|webp)$/i, 'ไฟล์สลิปไม่ถูกต้อง'),
});

export const topupReview = z.object({
  topup_id: z.uuid(),
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(300).optional(),
});

/**
 * แอดมินปรับยอดเงินลูกค้า (หน้า /admin/customers/[id])
 * kind: adjust = เพิ่ม/หักเงิน · refund = คืนเครดิต (ต้องเป็นยอดบวก) → บันทึกใน wallet_transactions.reason
 * note = หมายเหตุ ไม่บังคับ (เว้นว่างได้)
 */
export const balanceAdjust = z
  .object({
    delta_satang: z
      .number()
      .int()
      .refine((v) => v !== 0 && Math.abs(v) <= 10_000_000, 'จำนวนเงินไม่ถูกต้อง'),
    kind: z.enum(['adjust', 'refund']).default('adjust'),
    note: z
      .string()
      .trim()
      .max(300)
      .optional()
      .transform((v) => v || undefined),
  })
  .refine((d) => d.kind !== 'refund' || d.delta_satang > 0, {
    message: 'คืนเครดิตต้องเป็นยอดบวก',
    path: ['delta_satang'],
  });
