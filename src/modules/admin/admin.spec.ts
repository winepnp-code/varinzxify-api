import { describe, expect, it } from 'vitest';

import { toCsv } from './csv';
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
