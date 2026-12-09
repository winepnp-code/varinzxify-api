import { describe, expect, it } from 'vitest';

import { cardProgress } from './reward.logic';

describe('cardProgress', () => {
  it('บัตร 10 ช่อง มี 7 ดาว → เต็ม 7 ช่อง ขาดอีก 3 ดาวถึงรางวัล 10 ดาว', () => {
    expect(cardProgress(7, 10, 10)).toEqual({ filled: 7, to_next_reward: 3 });
  });

  it('ครบ 10 ดาว → บัตรเต็ม ไม่ขาด', () => {
    expect(cardProgress(10, 10, 10)).toEqual({ filled: 10, to_next_reward: 0 });
  });

  it('11 ดาว → ขึ้นบัตรใบใหม่ 1 ช่อง', () => {
    expect(cardProgress(11, 10, 10).filled).toBe(1);
  });

  it('ยังไม่มีดาว', () => {
    expect(cardProgress(0, 10, null)).toEqual({
      filled: 0,
      to_next_reward: null,
    });
  });
});
