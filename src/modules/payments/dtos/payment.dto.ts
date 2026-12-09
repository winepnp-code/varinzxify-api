import { z } from 'zod';

export const slipSubmit = z.object({
  payment_id: z.uuid(),
  storage_path: z
    .string()
    .regex(/^[0-9a-f-]{36}\/[\w.-]+\.(png|jpe?g|webp)$/i, 'ไฟล์สลิปไม่ถูกต้อง'),
  declared_amount_satang: z.number().int().positive(),
  transferred_at: z.iso.datetime({ offset: true }).optional(),
});

export const slipReview = z.object({
  slip_id: z.uuid(),
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(300).optional(),
});

export const refundInput = z.object({
  payment_id: z.uuid(),
  amount_satang: z.number().int().positive(),
  reason: z.string().trim().min(3).max(300),
});

/** อนุญาตเฉพาะรูปภาพตามนามสกุลและ MIME — ตรวจซ้ำที่ bucket policy */
export const SLIP_MIME = ['image/png', 'image/jpeg', 'image/webp'] as const;
