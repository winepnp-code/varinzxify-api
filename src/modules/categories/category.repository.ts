import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import type { CategoryWithCount } from './types/category.type';

export const categoryRepository = {
  async listActive(): Promise<CategoryWithCount[]> {
    const { data, error } = await db()
      .from('categories')
      .select('id, slug, name, kind, icon, image_path, sort, products(count)')
      .eq('active', true)
      .eq('products.status', 'active')
      .order('sort');
    if (error) throw error;
    return (
      (data ?? []) as unknown as (CategoryWithCount & {
        products: { count: number }[];
      })[]
    ).map(({ products, ...c }) => ({
      ...c,
      product_count: products[0]?.count ?? 0,
    }));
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
};
