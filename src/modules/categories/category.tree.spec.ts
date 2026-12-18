import { describe, expect, it } from 'vitest';

import { ancestors, descendantIds, withTree } from './category.tree';

// ต้นไม้ตัวอย่าง: เกม (ลด 10%) → มือถือ → RoV · แอป (ไม่มีส่วนลด)
const rows = [
  { id: 'game', slug: 'game', parent_id: null, discount_percent: 10, direct_product_count: 0 },
  { id: 'mobile', slug: 'mobile', parent_id: 'game', discount_percent: 0, direct_product_count: 0 },
  { id: 'rov', slug: 'rov', parent_id: 'mobile', discount_percent: 0, direct_product_count: 3 },
  { id: 'pc', slug: 'pc', parent_id: 'game', discount_percent: 25, direct_product_count: 2 },
  { id: 'app', slug: 'app', parent_id: null, discount_percent: 0, direct_product_count: 5 },
];

describe('category tree helpers', () => {
  it('collects descendants and ancestors', () => {
    expect(descendantIds(rows, 'game').sort()).toEqual(['game', 'mobile', 'pc', 'rov']);
    expect(ancestors(rows, 'rov').map((r) => r.id)).toEqual(['mobile', 'game']);
  });

  it('sums products through children and inherits the nearest discount', () => {
    const tree = new Map(withTree(rows).map((r) => [r.id, r]));
    expect(tree.get('game')).toMatchObject({ product_count: 5, children_count: 2, effective_discount: 10 });
    expect(tree.get('rov')).toMatchObject({ product_count: 3, children_count: 0, effective_discount: 10 });
    expect(tree.get('pc')!.effective_discount).toBe(25);
    expect(tree.get('app')!.effective_discount).toBe(0);
  });
});
