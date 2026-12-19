import { describe, expect, it } from 'vitest';

import { deployMessage, shouldAlertDown } from './monitor-telegram';

/** กติกาแจ้ง Telegram ของงาน monitor (monitor-telegram.ts) */
describe('monitor telegram', () => {
  it('announces a deploy only when a known version changes', () => {
    expect(deployMessage(undefined, 'abc1234def')).toBeNull(); // ครั้งแรกที่เห็น = จำไว้เฉย ๆ
    expect(deployMessage('abc1234def', 'abc1234def')).toBeNull();
    expect(deployMessage('abc1234def', undefined)).toBeNull(); // ไม่ได้รันบน Vercel
    const text = deployMessage('abc1234def', 'fff9999aaa', 'feat: แจ้งเตือน Telegram\n\nรายละเอียด')!;
    expect(text).toContain('[อัปเดตระบบ]');
    expect(text).toContain('fff9999 (เดิม abc1234)');
    expect(text).toContain('รายการ: feat: แจ้งเตือน Telegram');
    expect(text).not.toContain('รายละเอียด');
  });

  it('alerts a database outage once, then at most hourly', () => {
    const t = Date.parse('2026-12-19T10:00:00Z');
    expect(shouldAlertDown(0, t)).toBe(true);
    expect(shouldAlertDown(t, t + 5 * 60_000)).toBe(false);
    expect(shouldAlertDown(t, t + 60 * 60_000)).toBe(true);
  });
});
