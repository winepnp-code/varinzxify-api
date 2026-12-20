import { z } from 'zod';

import { playerUidSchema } from '../../../shared/validators';

export const addCartItem = z.object({
  variant_id: z.uuid(),
  quantity: z.number().int().min(1).max(10).default(1),
  player_uid: playerUidSchema.optional(),
  player_server: z.string().trim().min(1).max(60).optional(),
  // อัปเกรดสิทธิ์ฟอนต์: id ใบอนุญาตเดิม (สมาชิกเท่านั้น · ราคาส่วนต่างคิดใน place_order)
  upgrade_license_id: z.uuid().optional(),
});

export const updateCartItem = z.object({
  item_id: z.uuid(),
  quantity: z.number().int().min(0).max(10), // 0 = ลบ
});
