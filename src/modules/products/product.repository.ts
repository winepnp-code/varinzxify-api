import { rangeOf, unwrap } from '../../common/http/http';
import type { ProductVariant, SaleType } from '../../database';
import { db } from '../../database/supabase.service';

import type { ProductListQuery, ProductUpsert } from './dtos/product.dto';
import type {
  ProductDetail,
  ProductImage,
  ProductListItem,
} from './types/product.type';

const LIST_COLUMNS = `id, slug, name, short_description, kind, status, rating_avg, rating_count, sold_count, is_featured, created_at,
  category:categories(slug, name),
  images:product_images(storage_path, alt, width, height, sort),
  variants:product_variants(sale_price_satang, original_price_satang, active, sale_type)`;

type Row = Omit<
  ProductListItem,
  'image' | 'from_price_satang' | 'original_price_satang'
> & {
  images: (ProductImage & { sort: number })[];
  variants: {
    sale_price_satang: number;
    original_price_satang: number | null;
    active: boolean;
    sale_type: SaleType;
  }[];
};

function toListItem(row: Row): ProductListItem {
  const {
    images,
    variants,
    cat: _cat,
    ...rest
  } = row as Row & {
    cat?: unknown;
  };
  const active = variants
    .filter((v) => v.active)
    .sort((a, b) => a.sale_price_satang - b.sale_price_satang);
  const cheapest = active[0];
  const image = [...images].sort((a, b) => a.sort - b.sort)[0];
  return {
    ...rest,
    image: image
      ? {
          storage_path: image.storage_path,
          alt: image.alt,
          width: image.width,
          height: image.height,
        }
      : null,
    from_price_satang: cheapest?.sale_price_satang ?? null,
    original_price_satang: cheapest?.original_price_satang ?? null,
    sale_badge: active.some((v) => v.sale_type === 'preorder')
      ? 'preorder'
      : active.some((v) => v.sale_type === 'made_to_order')
        ? 'made_to_order'
        : null,
  };
}

const ORDER: Record<
  ProductListQuery['sort'],
  { column: string; ascending: boolean }
> = {
  popular: { column: 'sold_count', ascending: false },
  newest: { column: 'created_at', ascending: false },
  rating: { column: 'rating_avg', ascending: false },
  // เรียงราคาทำหลังโหลด (ราคาอยู่ในแพ็กเกจ) — ภายในหน้าเดียวกัน
  price_asc: { column: 'sort', ascending: true },
  price_desc: { column: 'sort', ascending: true },
};

export const productRepository = {
  async list(
    query: ProductListQuery,
  ): Promise<{ items: ProductListItem[]; total: number }> {
    const order = ORDER[query.sort];
    let req = db()
      .from('products')
      // หมวดที่ถูกซ่อน (categories.active = false) ไม่แสดงสินค้าในหมวดนั้นหน้าร้าน
      .select(`${LIST_COLUMNS}, cat:categories!inner(slug, active)`, {
        count: 'exact',
      })
      .in('status', ['active', 'out_of_stock'])
      .eq('cat.active', true)
      .order(order.column, { ascending: order.ascending })
      .order('sort', { ascending: true })
      .range(...rangeOf(query));
    if (query.category) req = req.eq('cat.slug', query.category);
    if (query.featured) req = req.eq('is_featured', true);
    if (query.q)
      req = req.textSearch(
        'search',
        query.q
          .split(/\s+/)
          .map((w) => `${w}:*`)
          .join(' & '),
        { config: 'simple' },
      );

    const { data, error, count } = await req;
    if (error) throw error;
    let items = ((data ?? []) as unknown as Row[]).map(toListItem);
    if (query.onSale)
      items = items.filter(
        (i) =>
          i.original_price_satang &&
          i.from_price_satang &&
          i.original_price_satang > i.from_price_satang,
      );
    if (query.sort === 'price_asc')
      items.sort(
        (a, b) => (a.from_price_satang ?? 0) - (b.from_price_satang ?? 0),
      );
    if (query.sort === 'price_desc')
      items.sort(
        (a, b) => (b.from_price_satang ?? 0) - (a.from_price_satang ?? 0),
      );
    return { items, total: count ?? items.length };
  },

  async getBySlug(slug: string): Promise<ProductDetail | null> {
    const { data, error } = await db()
      .from('products')
      .select(
        `*, category:categories(slug, name),
        images:product_images(storage_path, alt, width, height, sort),
        variants:product_variants(id, product_id, code, name, account_type, duration_days, original_price_satang, sale_price_satang,
          delivery_mode, stock_counter, low_stock_threshold, devices, warranty, warranty_days, renewable, active, sort,
          sale_type, lead_days_min, lead_days_max),
        addons:product_addons(id, name, price_satang, active),
        cat:categories!inner(active)`,
      )
      .eq('slug', slug)
      .eq('cat.active', true)
      .in('status', ['active', 'out_of_stock'])
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    const row = data as unknown as Omit<
      ProductDetail,
      'images' | 'variants' | 'addons'
    > & {
      images: (ProductImage & { sort: number })[];
      variants: ProductVariant[];
      addons: {
        id: string;
        name: string;
        price_satang: number;
        active: boolean;
      }[];
    };
    const { data: stock } = await db().rpc('public_variant_stock', {
      p_product: row.id,
    });
    const available = new Map(
      ((stock ?? []) as { variant_id: string; available: number | null }[]).map(
        (s) => [s.variant_id, s.available],
      ),
    );
    const { cat: _cat, ...base } = row as typeof row & { cat?: unknown };
    return {
      ...base,
      images: row.images
        .sort((a, b) => a.sort - b.sort)
        .map(({ sort: _s, ...img }) => img),
      variants: row.variants
        .filter((v) => v.active)
        .sort((a, b) => a.sort - b.sort)
        .map((v) => ({ ...v, available: available.get(v.id) ?? null })),
      addons: row.addons
        .filter((a) => a.active)
        .map(({ active: _a, ...a }) => a),
    };
  },

  async upsert(input: ProductUpsert, id?: string) {
    const { variants, ...product } = input;
    const saved = unwrap(
      await (
        id
          ? db().from('products').update(product).eq('id', id)
          : db().from('products').insert(product)
      )
        .select('id')
        .single(),
      'สินค้า',
    ) as { id: string };
    const rows = variants.map((v) => ({ ...v, product_id: saved.id }));
    unwrap(
      await db()
        .from('product_variants')
        .upsert(rows, { onConflict: 'product_id,code' })
        .select('id'),
    );
    return saved.id;
  },

  async archive(id: string) {
    unwrap(
      await db()
        .from('products')
        .update({ status: 'archived' })
        .eq('id', id)
        .select('id')
        .single(),
      'สินค้า',
    );
  },
};
