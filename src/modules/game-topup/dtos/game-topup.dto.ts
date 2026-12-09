import { z } from 'zod';

/** POST /game-topup/orders — สั่งเติมเกมทันที (จ่ายด้วยยอดเงินในกระเป๋า ไม่ผ่านตะกร้า) */
export const gameTopupOrderInput = z.object({
  variant_id: z.uuid(),
  player_uid: z.string().trim().min(1, 'กรุณากรอก UID').max(60),
  player_server: z.string().trim().max(60).optional(),
  coupon_code: z.string().trim().max(40).optional(),
  // ป้องกันกดซ้ำ/เน็ตหลุดแล้วส่งใหม่ → ได้คำสั่งซื้อเดิม ไม่ตัดเงินซ้ำ
  idempotency_key: z.string().min(8).max(100),
});

/** POST /admin/game-topup/import — นำเกมจาก wePAY มาเป็นสินค้า (ซ้ำ = อัปเดตแพ็กเกจ/ราคา) */
export const gameTopupImportInput = z.object({
  company_id: z.string().regex(/^[A-Z0-9-]{1,30}$/, 'รหัสเกมไม่ถูกต้อง'),
  category_id: z.uuid().optional(), // ต้องมีเมื่อนำเข้าครั้งแรก
  markup_percent: z.number().min(0).max(100).optional(), // ไม่ส่ง = ใช้ค่าตั้ง game_topup.markup_percent
  status: z.enum(['draft', 'active']).default('draft'),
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
export type GameTopupImportInput = z.infer<typeof gameTopupImportInput>;
