import { fromDbError, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import { withTree } from './category.tree';
import type { AdminCategory, CategoryWithCount } from './types/category.type';

const COLUMNS =
  'id, slug, name, kind, icon, image_path, sort, parent_id, featured, featured_sort, discount_percent';

type Raw = { products: { count: number }[] } & Record<string, unknown>;

/** แถวดิบ → นับสินค้าตรงในหมวด (products(count)) */
function flatten<T>(data: unknown): (T & { direct_product_count: number })[] {
  return ((data ?? []) as Raw[]).map(({ products, ...c }) => ({
    ...(c as T),
    direct_product_count: products[0]?.count ?? 0,
  }));
}

export const categoryRepository = {
  /** หน้าร้าน: เฉพาะหมวดที่แสดง + นับเฉพาะสินค้าที่ขายอยู่ */
  async listActive(): Promise<CategoryWithCount[]> {
    const { data, error } = await db()
      .from('categories')
      .select(`${COLUMNS}, products(count)`)
      .eq('active', true)
      .eq('products.status', 'active')
      .order('sort');
    if (error) throw error;
    return withTree(flatten<CategoryWithCount>(data)).map(
      ({ direct_product_count: _d, ...c }) => c,
    );
  },

  /** หลังบ้าน: ทุกหมวดรวมที่ซ่อน + นับสินค้าทุกสถานะ (หมวดที่มีสินค้า = รับหมวดย่อยไม่ได้) */
  async listAll(): Promise<AdminCategory[]> {
    const { data, error } = await db()
      .from('categories')
      .select(`${COLUMNS}, active, invoice_item, products(count)`)
      .order('sort');
    if (error) throw error;
    return withTree(flatten<AdminCategory>(data));
  },

  async upsert(input: Record<string, unknown>, id?: string) {
    return unwrap(
      await (
        id
          ? db().from('categories').update(input).eq('id', id)
          : db().from('categories').insert(input)
      )
        .select('id')
        .single(),
      'หมวดหมู่',
    ) as { id: string };
  },

  /** ย้ายหมวด → move_category() ตรวจวน/ลึกเกิน/ปลายทางมีสินค้า */
  async move(id: string, parent: string | null) {
    const { error } = await db().rpc('move_category', {
      p_id: id,
      p_parent: parent,
    });
    if (error) throw fromDbError(error) ?? error;
  },

  async reorder(ids: string[], featured: boolean) {
    const { error } = await db().rpc('reorder_categories', {
      p_ids: ids,
      p_featured: featured,
    });
    if (error) throw fromDbError(error) ?? error;
  },

  async setFlags(
    id: string,
    flags: { featured?: boolean; discount_percent?: number },
  ) {
    unwrap(
      await db()
        .from('categories')
        .update(flags)
        .eq('id', id)
        .select('id')
        .single(),
      'หมวดหมู่',
    );
  },
};
