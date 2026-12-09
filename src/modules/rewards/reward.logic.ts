/** ตรรกะล้วนของบัตรสะสมดาว (ทดสอบได้โดยไม่ต้องมีฐานข้อมูล) */
export function cardProgress(
  stars: number,
  slots: number,
  cheapestReward: number | null,
) {
  const safeSlots = Math.max(1, slots);
  const filled = stars === 0 ? 0 : ((stars - 1) % safeSlots) + 1;
  return {
    filled: Math.min(filled, safeSlots),
    to_next_reward:
      cheapestReward === null ? null : Math.max(0, cheapestReward - stars),
  };
}
