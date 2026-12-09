import { describe, expect, it } from 'vitest';

import { productListQuery, productUpsert } from './dtos/product.dto';

describe('productListQuery', () => {
  it('ใส่ค่าเริ่มต้น', () => {
    expect(productListQuery.parse({})).toMatchObject({
      sort: 'popular',
      page: 1,
      pageSize: 24,
    });
  });

  it('จำกัด pageSize ไม่ให้โหลดทั้งหมดพร้อมกัน', () => {
    expect(productListQuery.safeParse({ pageSize: '500' }).success).toBe(false);
  });

  it('ปฏิเสธ slug หมวดที่มีอักขระแปลก', () => {
    expect(productListQuery.safeParse({ category: '../etc' }).success).toBe(
      false,
    );
  });
});

describe('productUpsert', () => {
  const base = {
    category_id: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
    slug: 'netflix',
    name: 'Netflix',
    variants: [
      { code: 'share5_30d', name: 'หาร 5 จอ 30 วัน', sale_price_satang: 12900 },
    ],
  };

  it('ผ่านเมื่อข้อมูลครบ', () => {
    expect(productUpsert.safeParse(base).success).toBe(true);
  });

  it('ราคาปกติต้องมากกว่าราคาขาย', () => {
    const r = productUpsert.safeParse({
      ...base,
      variants: [{ ...base.variants[0], original_price_satang: 10000 }],
    });
    expect(r.success).toBe(false);
  });

  it('ต้องมีอย่างน้อยหนึ่งแพ็กเกจ', () => {
    expect(productUpsert.safeParse({ ...base, variants: [] }).success).toBe(
      false,
    );
  });
});
