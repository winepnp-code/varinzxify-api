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

export const balanceAdjust = z.object({
  delta_satang: z
    .number()
    .int()
    .refine((v) => v !== 0 && Math.abs(v) <= 10_000_000, 'จำนวนเงินไม่ถูกต้อง'),
  note: z.string().trim().min(3, 'กรุณาระบุเหตุผล').max(300),
});
