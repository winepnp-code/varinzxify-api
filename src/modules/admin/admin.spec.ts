import { describe, expect, it } from 'vitest';

import { toCsv } from './csv';
import { dailySeries, mixBy } from './dashboard-math';
import { RESOURCES } from './resources';

describe('toCsv', () => {
  it('escape จุลภาค เครื่องหมายคำพูด และกัน formula injection', () => {
    const csv = toCsv(
      [{ a: 'x,"y"', b: '=HYPERLINK(1)' }],
      [
        { name: 'a', label: 'A' },
        { name: 'b', label: 'B' },
      ],
    );
    expect(csv).toContain('"x,""y"""');
    expect(csv).toContain("'=HYPERLINK(1)");
  });
});

describe('resources', () => {
  it('คูปองต้องกรอกส่วนลด % หรือ บาท อย่างใดอย่างหนึ่ง', () => {
    const s = RESOURCES.coupons!.schema;
    expect(s.safeParse({ code: 'hello', discount_percent: 10 }).success).toBe(
      true,
    );
    expect(
      s.safeParse({ code: 'hello', discount_percent: 10, discount_satang: 500 })
        .success,
    ).toBe(false);
    expect(s.safeParse({ code: 'hello' }).success).toBe(false);
  });
  it('แบนเนอร์ไม่รับลิงก์ javascript:', () => {
    expect(
      RESOURCES.banners!.schema.safeParse({
        title: 'x',
        placement: 'hero',
        link: 'javascript:alert(1)',
      }).success,
    ).toBe(false);
  });
});

describe('dashboard-math (Dashboard หลังบ้าน)', () => {
  it('ยอดรายวันครบทุกวัน วันที่ไม่มียอด = 0 และนับจำนวนออเดอร์', () => {
    const now = new Date('2026-12-10T05:00:00Z'); // 12:00 เวลาไทย
    const s = dailySeries(
      [
        { amount_satang: 1000, paid_at: '2026-12-10T01:00:00Z' },
        { amount_satang: 500, paid_at: '2026-12-10T02:00:00Z' },
        // 2026-12-08 23:30 UTC = 2026-12-09 06:30 เวลาไทย
        { amount_satang: 300, paid_at: '2026-12-08T23:30:00Z' },
        { amount_satang: 999, paid_at: '2026-11-01T00:00:00Z' }, // นอกช่วง
      ],
      3,
      now,
    );
    expect(s).toEqual([
      { date: '2026-12-08', sales_satang: 0, orders: 0 },
      { date: '2026-12-09', sales_satang: 300, orders: 1 },
      { date: '2026-12-10', sales_satang: 1500, orders: 2 },
    ]);
  });

  it('สัดส่วนรวมยอดตาม key เรียงมากไปน้อย และนับออเดอร์ไม่ซ้ำ', () => {
    const m = mixBy([
      { key: 'game', sales_satang: 200, order_id: 'a' },
      { key: 'app', sales_satang: 500, order_id: 'a' },
      { key: 'app', sales_satang: 100, order_id: 'a' },
      { key: 'app', sales_satang: 100, order_id: 'b' },
    ]);
    expect(m).toEqual([
      { key: 'app', sales_satang: 700, orders: 2 },
      { key: 'game', sales_satang: 200, orders: 1 },
    ]);
    expect(m.reduce((n, x) => n + x.sales_satang, 0)).toBe(900);
  });
});
