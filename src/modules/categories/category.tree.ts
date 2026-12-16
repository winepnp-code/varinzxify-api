/**
 * คำนวณข้อมูลต้นไม้หมวดหมู่จากรายการแบน (ไม่เรียกฐานข้อมูล ทดสอบได้ใน category.tree.spec.ts)
 * ใช้โดย category.service.ts (หน้าร้าน + หลังบ้าน) และ product.repository.ts (กรองสินค้ารวมหมวดย่อย)
 * กติกาเดียวกับฐานข้อมูล: migrations/20270106000000_category_tree.sql
 */
export interface TreeRow {
  id: string;
  slug: string;
  parent_id?: string | null;
  discount_percent?: number;
  direct_product_count: number;
}

/** หมวดนี้ + หมวดย่อยทุกชั้น (id) */
export function descendantIds(rows: TreeRow[], id: string): string[] {
  const out = [id];
  for (let i = 0; i < out.length && i < 1000; i++)
    for (const r of rows) if (r.parent_id === out[i]) out.push(r.id);
  return out;
}

/** หมวดแม่ไล่ขึ้นไปจนถึงหมวดหลัก (ใกล้สุดก่อน) ← breadcrumb + ส่วนลดรับต่อ */
export function ancestors<T extends TreeRow>(rows: T[], id: string): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: T[] = [];
  let cur = byId.get(id)?.parent_id;
  while (cur && out.length < 10) {
    const p = byId.get(cur);
    if (!p) break;
    out.push(p);
    cur = p.parent_id;
  }
  return out;
}

/** เติม product_count (รวมหมวดย่อย), children_count, effective_discount */
export function withTree<T extends TreeRow>(rows: T[]) {
  return rows.map((r) => {
    const ids = new Set(descendantIds(rows, r.id));
    const own = r.discount_percent ?? 0;
    return {
      ...r,
      product_count: rows
        .filter((x) => ids.has(x.id))
        .reduce((sum, x) => sum + x.direct_product_count, 0),
      children_count: rows.filter((x) => x.parent_id === r.id).length,
      effective_discount:
        own > 0
          ? own
          : (ancestors(rows, r.id).find((a) => (a.discount_percent ?? 0) > 0)
              ?.discount_percent ?? 0),
    };
  });
}
