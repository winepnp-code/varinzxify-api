import { z } from 'zod';

export const redeemInput = z.object({
  reward_id: z.uuid(),
  /** UUID ต่อการกดหนึ่งครั้ง — กดซ้ำได้ผลเดิม ไม่ตัดดาวซ้ำ */
  request_key: z.uuid(),
});
