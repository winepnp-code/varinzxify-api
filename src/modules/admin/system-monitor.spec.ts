import { describe, expect, it } from 'vitest';

import { type Check, decideAlert, overall } from './system-monitor';

/** กติกาการแจ้ง Telegram ของงาน monitor (system-monitor.ts decideAlert) */
const ok = (key: string): Check => ({
  key,
  label: key,
  level: 'ok',
  detail: 'ปกติ',
});
const fail = (key: string): Check => ({
  key,
  label: key,
  level: 'fail',
  detail: 'เสีย',
});
const warn = (key: string): Check => ({
  key,
  label: key,
  level: 'warn',
  detail: 'ช้า',
});
const at = (min: number) => new Date(Date.UTC(2027, 0, 1, 0, min));

describe('system monitor alerts', () => {
  it('overall level: fail > warn > ok', () => {
    expect(overall([ok('a'), warn('b')])).toBe('warn');
    expect(overall([warn('a'), fail('b')])).toBe('fail');
    expect(overall([ok('a')])).toBe('ok');
  });

  it('stays quiet while healthy', () => {
    const r = decideAlert(null, [ok('database'), ok('queue')], at(0));
    expect(r.text).toBeNull();
    expect(r.state.level).toBe('ok');
  });

  it('alerts on the first problem, then waits an hour before repeating', () => {
    const first = decideAlert(null, [fail('database')], at(0));
    expect(first.text).toContain('🚨 ระบบมีปัญหา');
    expect(first.text).toContain('database');

    const again = decideAlert(first.state, [fail('database')], at(30));
    expect(again.text).toBeNull();
    expect(again.state.alerted_at).toBe(first.state.alerted_at);

    const hourLater = decideAlert(again.state, [fail('database')], at(60));
    expect(hourLater.text).toContain('(ยังไม่หาย)');
  });

  it('alerts again at once when the set of problems changes', () => {
    const first = decideAlert(null, [fail('database'), ok('queue')], at(0));
    const changed = decideAlert(
      first.state,
      [fail('database'), warn('queue')],
      at(5),
    );
    expect(changed.text).toContain('queue');
    expect(changed.text).not.toContain('ยังไม่หาย');
  });

  it('sends a recovery message once, then is quiet', () => {
    const down = decideAlert(null, [warn('queue')], at(0));
    expect(down.text).toContain('⚠️ ระบบควรตรวจสอบ');
    const up = decideAlert(down.state, [ok('queue')], at(5));
    expect(up.text).toBe('✅ ระบบกลับมาทำงานปกติแล้ว');
    expect(decideAlert(up.state, [ok('queue')], at(10)).text).toBeNull();
  });
});
