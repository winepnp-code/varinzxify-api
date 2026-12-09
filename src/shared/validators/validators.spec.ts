import { describe, expect, it } from 'vitest';

import { formatTHB, playerUidSchema } from './';

describe('formatTHB', () => {
  it('จัดรูปแบบเงินบาทจากสตางค์', () => {
    expect(formatTHB(12900)).toContain('129');
  });

  it('ไม่รับค่าติดลบหรือไม่ใช่จำนวนเต็ม', () => {
    expect(() => formatTHB(-1)).toThrow();
    expect(() => formatTHB(10.5)).toThrow();
  });
});

describe('playerUidSchema', () => {
  it('รับ UID ตัวเลข', () => {
    expect(playerUidSchema.safeParse('123456789').success).toBe(true);
  });

  it('ปฏิเสธ UID ที่มีอักขระแปลกหรือสั้นเกินไป', () => {
    expect(playerUidSchema.safeParse('12 34;--').success).toBe(false);
    expect(playerUidSchema.safeParse('123').success).toBe(false);
  });
});
