export interface StarCard {
  customer_code: string;
  stars: number;
  slots: number;
  /** ดาวในบัตรใบปัจจุบัน (0..slots) */
  filled: number;
  /** ต้องสะสมอีกกี่ดวงจึงแลกรางวัลที่ถูกที่สุดได้ (null = ไม่มีของรางวัล) */
  to_next_reward: number | null;
  next_expiry: { stars: number; at: string } | null;
}

export interface StarHistoryItem {
  id: string;
  delta: number;
  reason: string;
  expires_at: string | null;
  created_at: string;
}
