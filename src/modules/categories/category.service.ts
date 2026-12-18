import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { cached, invalidate } from '../../shared/cache/cache';

import { categoryRepository } from './category.repository';
import { descendantIds } from './category.tree';
import {
  categoryCreate,
  categoryFlags,
  categoryMove,
  categoryReorder,
  categoryUpsert,
} from './dtos/category.dto';

/** แก้หมวดแล้วล้าง cache หน้าร้าน (รายการหมวด + สินค้า/ราคาที่ขึ้นกับส่วนลดหมวด) */
const flush = () => invalidate('catalog:v1:*');

export const categoryService = {
  /** หน้าร้าน: หมวดที่แสดงแบบแบน + ข้อมูลต้นไม้ (parent_id, children_count, effective_discount) */
  list: () =>
    cached('catalog:v1:categories', 300, () => categoryRepository.listActive()),

  /** slug → slug ของหมวดนี้และหมวดย่อยทุกชั้น ← product.repository.ts (กรองสินค้าในหมวดรวม) */
  async slugsWithin(slug: string): Promise<string[]> {
    const rows = await categoryService.list();
    const root = rows.find((r) => r.slug === slug);
    if (!root) return [slug];
    const ids = new Set(
      descendantIds(
        rows.map((r) => ({ ...r, direct_product_count: 0 })),
        root.id,
      ),
    );
    return rows.filter((r) => ids.has(r.id)).map((r) => r.slug);
  },

  async upsert(actor: Actor | null, input: unknown, id?: string) {
    requirePermission(actor, 'products.manage');
    const saved = await categoryRepository.upsert(
      categoryUpsert.parse(input),
      id,
    );
    await flush();
    return saved;
  },

  // ---- หลังบ้าน /admin/categories (สิทธิ์ products.manage) ----
  async adminList(actor: Actor | null) {
    requirePermission(actor, 'products.manage');
    return categoryRepository.listAll();
  },

  /** เพิ่มหมวด (ใส่ในหมวดแม่ได้เลย) ต่อท้ายกลุ่ม · ตรวจกติกาต้นไม้ที่ trigger ในฐานข้อมูล */
  async create(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'products.manage');
    const body = categoryCreate.parse(input);
    const siblings = (await categoryRepository.listAll()).filter(
      (c) => (c.parent_id ?? null) === body.parent_id,
    );
    const saved = await categoryRepository.upsert({
      ...body,
      sort: siblings.reduce((max, c) => Math.max(max, c.sort + 1), 0),
    });
    await flush();
    return saved;
  },

  async move(actor: Actor | null, id: string, input: unknown) {
    requirePermission(actor, 'products.manage');
    await categoryRepository.move(id, categoryMove.parse(input).parent_id);
    await flush();
    return { ok: true };
  },

  async reorder(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'products.manage');
    const { ids, featured } = categoryReorder.parse(input);
    await categoryRepository.reorder(ids, featured);
    await flush();
    return { ok: true };
  },

  /** สลับ "หมวดแนะนำ" / ตั้งส่วนลดหมวด จากหน้าต้นไม้โดยไม่ต้องเปิดฟอร์มเต็ม */
  async setFlags(actor: Actor | null, id: string, input: unknown) {
    requirePermission(actor, 'products.manage');
    await categoryRepository.setFlags(id, categoryFlags.parse(input));
    await flush();
    return { ok: true };
  },
};
