import { errors, rangeOf, unwrap } from '../../common/http/http';
import type { ProductVariant, SaleType } from '../../database';
import { db } from '../../database/supabase.service';
import { disabledFontTiers } from '../fonts/font-availability';
import { providerSellable } from '../game-topup/game-topup.rules';

import { categoryService } from '../categories/category.service';

import { applyClearance, storefrontClearance } from './clearance';
import { isRemovedVariant, REMOVED_PREFIX } from './removed-variant';

import type { ProductListQuery, ProductUpsert } from './dtos/product.dto';
import type {
  ProductDetail,
  ProductImage,
  ProductListItem,
} from './types/product.type';

const LIST_COLUMNS = `id, slug, name, short_description, icon, kind, status, rating_avg, rating_count, sold_count, is_featured, created_at,
  category:categories(slug, name, icon),
  images:product_images(storage_path, alt, width, height, sort),
  variants:product_variants(id, code, sale_price_satang, original_price_satang, active, sale_type, delivery_mode, stock_counter)`;

type Row = Omit<
  ProductListItem,
  'image' | 'from_price_satang' | 'original_price_satang'
> & {
  images: (ProductImage & { sort: number })[];
  variants: {
    id: string;
    code: string;
    sale_price_satang: number;
    original_price_satang: number | null;
    active: boolean;
    sale_type: SaleType;
    delivery_mode: ProductVariant['delivery_mode'];
    stock_counter: number | null;
  }[];
};

type Clearance = Awaited<ReturnType<typeof storefrontClearance>>;

/** ใช้กติกาเดียวกันทั้งการ์ดร้านทั่วไปและ /fonts โดยอ่านสวิตช์สิทธิ์ครั้งเดียวต่อรายการสินค้า */
async function toListItems(rows: Row[], cl: Clearance) {
  const disabled = rows.some((row) => row.kind === 'font') ? await disabledFontTiers() : null;
  return rows.map((row) => toListItem(row, cl, row.kind === 'font' ? disabled : null));
}

/** แถวจากฐานข้อมูล → การ์ดสินค้า (ราคาเริ่มต้นใช้ราคาหลังลดค้างสต๊อกแล้ว ← clearance.ts) */
function toListItem(row: Row, cl: Clearance, disabled: Set<string> | null): ProductListItem {
  const {
    images,
    variants,
    cat: _cat,
    ...rest
  } = row as Row & {
    cat?: unknown;
  };
  const active = variants
    .filter((v) => v.active && !disabled?.has(v.code))
    .map((v) => applyClearance(v, cl.live, cl.category))
    .sort((a, b) => a.sale_price_satang - b.sale_price_satang);
  const cheapest = active[0];
  // ไม่รวมยอดบางส่วนหรือเดาสต๊อกที่ต้องตรวจจากคลัง/ผู้ให้บริการในหน้ารายละเอียด
  const counted = active.length > 0 && active.every(
    (v) => v.sale_type === 'instant' && v.delivery_mode === 'manual' && v.stock_counter !== null,
  );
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
    to_price_satang: active.at(-1)?.sale_price_satang ?? null,
    stock_total: counted ? active.reduce((sum, v) => sum + v.stock_counter!, 0) : null,
    original_price_satang: cheapest?.original_price_satang ?? null,
    sale_badge: active.some((v) => v.sale_type === 'preorder')
      ? 'preorder'
      : active.some((v) => v.sale_type === 'made_to_order')
        ? 'made_to_order'
        : null,
    clearance_badge: active.some((v) => v.clearance) ? cl.settings.badge : null,
  };
}

const ORDER: Record<
  ProductListQuery['sort'],
  { column: string; ascending: boolean }
> = {
  manual: { column: 'sort', ascending: true },
  popular: { column: 'sold_count', ascending: false },
  newest: { column: 'created_at', ascending: false },
  rating: { column: 'rating_avg', ascending: false },
  // เรียงราคาทำหลังโหลด (ราคาอยู่ในแพ็กเกจ) — ภายในหน้าเดียวกัน
  price_asc: { column: 'sort', ascending: true },
  price_desc: { column: 'sort', ascending: true },
};

/**
 * ลำดับสินค้าแนะนำหน้าแรก = รายการ id ใน store_settings key นี้ (ไม่เปิดให้หน้าร้านอ่านตรง)
 *   แยกจากลำดับในหมวด (products.sort) → เรียงกลุ่มหนึ่งไม่กระทบอีกกลุ่ม
 */
const FEATURED_ORDER_KEY = 'featured_order';
/** กลุ่มที่จัดลำดับได้มีสินค้าได้ไม่เกินเท่านี้ (ตรงกับ dtos/product.dto.ts productReorder) */
const MAX_ORDER = 500;

/** อ่านลำดับสินค้าแนะนำ · ยังไม่เคยจัดหรืออ่านไม่ได้ = ว่าง → หน้าร้านเรียงตามยอดขาย */
async function featuredOrder(): Promise<string[]> {
  const { data } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', FEATURED_ORDER_KEY)
    .maybeSingle();
  const ids = (data as { value?: { ids?: unknown } } | null)?.value?.ids;
  return Array.isArray(ids) ? (ids as string[]) : [];
}

/** เรียงตามลำดับที่จัดไว้ · ตัวที่ยังไม่เคยจัด (เพิ่งติดดาว) อยู่หน้าสุด เหมือนสินค้าใหม่ในหมวด */
function byFeaturedOrder<T extends { id: string }>(items: T[], ids: string[]): T[] {
  const rank = new Map(ids.map((id, i) => [id, i]));
  return [...items].sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1));
}

/** รหัส error ของ Postgres: มีตารางอื่นอ้างถึง (23503 · รุ่น 18 ขึ้นไปใช้ 23001 กับ on delete restrict) · ค่าซ้ำ */
const PG_REFERENCED = ['23503', '23001'];
const PG_UNIQUE = '23505';

export const productRepository = {
  /**
   * เวลาจบดีลจริงของแต่ละสินค้า { product_id: ends_at } ← โปรโมชันที่เปิดอยู่ (ทุกชนิด) ที่ผูกแพ็กเกจของสินค้านั้น
   *   (promotions → promotion_items → product_variants) · หลายโปรเลือกอันที่จบก่อน · ไม่มีวันจบ = ไม่อยู่ในผลลัพธ์
   *   ใช้นับถอยหลังบนการ์ดดีลหน้าแรก (client store-showcase.tsx → products/deal-timer.tsx)
   */
  async dealEndsByProduct(productIds: string[]): Promise<Record<string, string>> {
    if (!productIds.length) return {};
    const now = new Date().toISOString();
    const { data: variants } = await db()
      .from('product_variants')
      .select('id, product_id')
      .in('product_id', productIds);
    const productOf = new Map(((variants ?? []) as { id: string; product_id: string }[]).map((v) => [v.id, v.product_id]));
    if (!productOf.size) return {};
    const { data: items } = await db()
      .from('promotion_items')
      .select('promotion_id, variant_id')
      .in('variant_id', [...productOf.keys()]);
    const links = (items ?? []) as { promotion_id: string; variant_id: string }[];
    if (!links.length) return {};
    const { data: promos } = await db()
      .from('promotions')
      .select('id, ends_at')
      .in('id', [...new Set(links.map((l) => l.promotion_id))])
      .eq('active', true)
      .or(`starts_at.is.null,starts_at.lte.${now}`)
      .gt('ends_at', now);
    const endOf = new Map(((promos ?? []) as { id: string; ends_at: string }[]).map((p) => [p.id, p.ends_at]));
    const out: Record<string, string> = {};
    for (const { promotion_id, variant_id } of links) {
      const ends = endOf.get(promotion_id);
      const product = productOf.get(variant_id);
      if (!ends || !product) continue;
      const prev = out[product];
      if (prev === undefined || Date.parse(ends) < Date.parse(prev)) out[product] = ends;
    }
    return out;
  },

  /** นับถึงเวลาจบ Flash Sale ที่เปิดอยู่และสิ้นสุดก่อนสุด */
  async flashSaleEndsAt(): Promise<string | null> {
    const now = new Date().toISOString();
    const { data } = await db()
      .from('promotions')
      .select('ends_at')
      .eq('active', true)
      .eq('kind', 'flash_sale')
      .or(`starts_at.is.null,starts_at.lte.${now}`)
      .gt('ends_at', now)
      .order('ends_at')
      .limit(1);
    return data?.[0]?.ends_at ?? null;
  },

  async list(
    query: ProductListQuery,
  ): Promise<{ items: ProductListItem[]; total: number }> {
    // สินค้าแนะนำที่จัดเอง: ลำดับอยู่นอกตาราง → ดึงทั้งกลุ่มมาเรียงก่อน แล้วค่อยตัดหน้า (ท้ายฟังก์ชัน)
    const featured =
      query.sort === 'manual' && query.featured ? await featuredOrder() : null;
    const order = ORDER[featured ? 'popular' : query.sort];
    let req = db()
      .from('products')
      // หมวดที่ถูกซ่อน (categories.active = false) ไม่แสดงสินค้าในหมวดนั้นหน้าร้าน
      .select(`${LIST_COLUMNS}, cat:categories!inner(slug, active)`, {
        count: 'exact',
      })
      .in('status', ['active', 'out_of_stock'])
      .eq('cat.active', true)
      // สินค้าหมด (out_of_stock) ไว้ท้ายทุกหน้า: active < out_of_stock ตามตัวอักษร
      .order('status', { ascending: true })
      .order(order.column, { ascending: order.ascending })
      .order(query.sort === 'manual' ? 'sold_count' : 'sort', {
        ascending: query.sort !== 'manual',
      })
      .range(...(featured ? rangeOf({ page: 1, pageSize: MAX_ORDER }) : rangeOf(query)));
    // หมวดรวม (มีหมวดย่อย) = สินค้าในหมวดย่อยทุกชั้น ← categories/category.service.ts slugsWithin
    if (query.category)
      req = req.in('cat.slug', await categoryService.slugsWithin(query.category));
    if (query.kind) req = req.eq('kind', query.kind); // ช่องทางขาย (channels.controller.ts)
    if (query.featured) req = req.eq('is_featured', true);
    // คำค้นสาธารณะ: เหลือเฉพาะตัวอักษร/ตัวเลขของทุกภาษา ตัดเครื่องหมายของ tsquery (& | ! ( ) : ' *) ออก
    // ค่าถูกส่งเป็นพารามิเตอร์อยู่แล้ว แต่เครื่องหมายพวกนี้ทำให้ to_tsquery พังเป็น error 500
    const words = (query.q ?? '')
      .split(/\s+/)
      .map((w) => w.replace(/[^\p{L}\p{M}\p{N}]/gu, ''))
      .filter((w) => /[\p{L}\p{N}]/u.test(w))
      .slice(0, 8);
    if (words.length)
      req = req.textSearch(
        'search',
        words.map((w) => `${w}:*`).join(' & '),
        { config: 'simple' },
      );

    const [{ data, error, count }, cl] = await Promise.all([
      req,
      storefrontClearance(),
    ]);
    if (error) throw error;
    let items = await toListItems((data ?? []) as unknown as Row[], cl);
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
    if (featured) items = byFeaturedOrder(items, featured);
    // สต๊อกนับได้แล้วเหลือ 0 ก็ถือว่าหมด ไปไว้ท้ายหน้านี้ (ลำดับอื่นคงเดิม)
    const out = (i: ProductListItem) => i.status === 'out_of_stock' || i.stock_total === 0;
    items = [...items.filter((i) => !out(i)), ...items.filter(out)];
    if (featured) {
      const [from, to] = rangeOf(query);
      items = items.slice(from, to + 1);
    }
    return { items, total: count ?? items.length };
  },

  /** ดึงการ์ดสินค้าตามรายการ id (เรียงตามลำดับที่ส่งมา) ← Section ของค้างสต๊อก (product.service.ts) */
  async byIds(ids: string[]): Promise<ProductListItem[]> {
    if (!ids.length) return [];
    const [{ data, error }, cl] = await Promise.all([
      db()
        .from('products')
        .select(`${LIST_COLUMNS}, cat:categories!inner(slug, active)`)
        .in('id', ids)
        .eq('status', 'active')
        .eq('cat.active', true),
      storefrontClearance(),
    ]);
    if (error) throw error;
    const items = await toListItems((data ?? []) as unknown as Row[], cl);
    return items.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  },

  async getBySlug(slug: string): Promise<ProductDetail | null> {
    const { data, error } = await db()
      .from('products')
      .select(
        `*, category:categories(slug, name, icon),
        images:product_images(storage_path, alt, width, height, sort),
        variants:product_variants(id, product_id, code, name, account_type, duration_days, original_price_satang, sale_price_satang,
          delivery_mode, stock_counter, low_stock_threshold, devices, warranty, warranty_days, renewable, active, sort,
          sale_type, lead_days_min, lead_days_max, delivery_template, provider_sku, provider_requires_server),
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
      variants: (ProductVariant & {
        delivery_template: unknown;
        provider_sku: string | null;
        provider_requires_server: boolean;
      })[];
      addons: {
        id: string;
        name: string;
        price_satang: number;
        active: boolean;
      }[];
    };
    // แพ็กเกจเติมเกมขายได้ไหม (wePAY เปิดจริง / โหมดทดสอบ) → game-topup.rules.ts
    const sellable = new Map<string, boolean>();
    for (const v of row.variants)
      if (v.delivery_mode === 'provider')
        sellable.set(v.id, await providerSellable(v.provider_sku));
    const [{ data: stock }, cl, disabled] = await Promise.all([
      db().rpc('public_variant_stock', { p_product: row.id }),
      storefrontClearance(),
      row.kind === 'font' ? disabledFontTiers() : null,
    ]);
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
        .filter((v) => v.active && !disabled?.has(v.code))
        .sort((a, b) => a.sort - b.sort)
        // ราคาลดของค้างสต๊อก (ถ้ามี) ← clearance.ts
        .map(({ delivery_template, provider_sku, ...v }) => ({
          ...applyClearance(v, cl.live, cl.category),
          available: available.get(v.id) ?? null,
          delivery_login_required:
            Boolean(delivery_template) || v.delivery_mode === 'provider',
          provider_available:
            v.delivery_mode !== 'provider' ||
            Boolean(provider_sku && sellable.get(v.id)),
        })),
      clearance_badge: cl.settings.badge,
      addons: row.addons
        .filter((a) => a.active)
        .map(({ active: _a, ...a }) => a),
    };
  },

  async upsert(input: ProductUpsert, id?: string, syncPrices?: ReadonlyMap<string,number>) {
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
    const rows = variants.map((v) => ({ ...v, product_id: saved.id,
      ...(syncPrices ? {wepay_synced_satang:syncPrices.get(v.code)} : {}) }));
    // แยกตัวเลือกเดิม (มี id) กับตัวใหม่ (ไม่มี id): ส่งปนกัน Supabase จริงจะใส่ id ของตัวใหม่เป็น null แล้วบันทึกไม่ผ่าน
    for (const group of [rows.filter((r) => r.id), rows.filter((r) => !r.id)])
      if (group.length)
        unwrap(await db().from('product_variants').upsert(group, { onConflict: 'product_id,code' }).select('id'));
    return saved.id;
  },

  /** สินค้าในกลุ่มที่จะจัดลำดับ เรียงแบบเดียวกับที่หน้าร้านแสดง (categoryId = null → สินค้าแนะนำ) */
  async orderList(categoryId: string | null) {
    const q = db()
      .from('products')
      .select('id, name, status, images:product_images(storage_path, sort)')
      .neq('status', 'archived');
    const rows = unwrap(
      await (categoryId ? q.eq('category_id', categoryId) : q.eq('is_featured', true))
        .order(categoryId ? 'sort' : 'sold_count', { ascending: Boolean(categoryId) })
        .order('sold_count', { ascending: false })
        .order('name')
        .limit(MAX_ORDER),
    ) as unknown as {
      id: string;
      name: string;
      status: string;
      images: { storage_path: string; sort: number }[];
    }[];
    const sorted = categoryId ? rows : byFeaturedOrder(rows, await featuredOrder());
    return sorted.map(({ images, ...r }) => ({
      ...r,
      image_path: [...images].sort((a, b) => a.sort - b.sort)[0]?.storage_path ?? null,
    }));
  },

  /** บันทึกลำดับทั้งกลุ่ม: หมวด → products.sort · สินค้าแนะนำ → store_settings (featured_order) */
  async reorder(ids: string[], categoryId: string | null, userId: string) {
    // ทุกตัวต้องอยู่ในกลุ่มนี้จริง ไม่งั้นไม่บันทึกเลย (แบ่งถามทีละ 100 กัน URL ยาวเกิน)
    const current: { id: string; sort: number }[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const q = db().from('products').select('id, sort').in('id', ids.slice(i, i + 100));
      current.push(
        ...(unwrap(
          await (categoryId ? q.eq('category_id', categoryId) : q.eq('is_featured', true)),
        ) as { id: string; sort: number }[]),
      );
    }
    const before = new Map(current.map((p) => [p.id, p.sort]));
    if (new Set(ids).size !== ids.length || before.size !== ids.length)
      throw errors.conflict(
        'product_mixed_groups',
        'รายการสินค้าเปลี่ยนไปแล้ว ปิดแล้วเปิดหน้าต่างจัดลำดับใหม่',
      );

    if (!categoryId) {
      unwrap(
        await db()
          .from('store_settings')
          .upsert({ key: FEATURED_ORDER_KEY, value: { ids }, is_public: false, updated_by: userId })
          .select('key')
          .single(),
      );
      return;
    }
    // แก้เฉพาะตัวที่ลำดับเปลี่ยน ทีละ 20 ตัว · เน็ตหลุดกลางทาง = กดบันทึกซ้ำได้ ผลเหมือนเดิม
    const changed = ids
      .map((id, i) => ({ id, sort: i + 1 }))
      .filter((p) => before.get(p.id) !== p.sort);
    for (let i = 0; i < changed.length; i += 20) {
      const results = await Promise.all(
        changed
          .slice(i, i + 20)
          .map((p) => db().from('products').update({ sort: p.sort }).eq('id', p.id)),
      );
      const failed = results.find((r) => r.error);
      if (failed) throw failed.error;
    }
  },

  /** ล้างลำดับที่จัดเอง → หน้าร้านเรียงตามยอดขาย (หมวด: sort = 0 ทั้งหมด · สินค้าแนะนำ: ลบ featured_order) */
  async resetOrder(categoryId: string | null) {
    const { error } = await (categoryId
      ? db().from('products').update({ sort: 0 }).eq('category_id', categoryId).neq('sort', 0)
      : db().from('store_settings').delete().eq('key', FEATURED_ORDER_KEY));
    if (error) throw error;
  },

  /** ตัวเลือก 1 ตัว + ข้อมูลที่ใช้ตัดสินว่าลบได้ไหม */
  async variantForRemoval(id: string) {
    const v = unwrap(
      await db()
        .from('product_variants')
        .select('id, product_id, code, delivery_mode, product:products(kind)')
        .eq('id', id)
        .maybeSingle(),
      'ตัวเลือกสินค้า',
    ) as unknown as {
      id: string;
      product_id: string;
      code: string;
      delivery_mode: string;
      product: { kind: string } | null;
    };
    const [siblings, line, discord] = await Promise.all([
      db().from('product_variants').select('id, code').eq('product_id', v.product_id),
      db().from('line_sticker_catalog').select('variant_id').eq('variant_id', id),
      db().from('discord_gift_catalog').select('variant_id').eq('variant_id', id),
    ]);
    return {
      ...v,
      // ตัวเลือกที่ระบบอื่นผูกไว้ (wePAY · ฟอนต์ · สติกเกอร์ LINE · Discord) ลบจากหน้านี้ไม่ได้
      managed:
        v.delivery_mode === 'provider' ||
        v.product?.kind === 'font' ||
        unwrap(line).length > 0 ||
        unwrap(discord).length > 0,
      others: (unwrap(siblings) as { id: string; code: string }[]).filter((s) => s.id !== id && !isRemovedVariant(s))
        .length,
    };
  },

  /** ลบถาวรถ้าไม่มีอะไรอ้างถึง · มีประวัติ (ฐานข้อมูลไม่ยอมให้ลบ) = ปิดขายและซ่อน */
  async removeVariant(v: { id: string; code: string }): Promise<'deleted' | 'hidden'> {
    const { error } = await db().from('product_variants').delete().eq('id', v.id);
    if (!error) return 'deleted';
    if (!PG_REFERENCED.includes(error.code)) throw error;
    await this.renameVariant(v.id, `${REMOVED_PREFIX}${v.code}`);
    return 'hidden';
  },

  /** กู้คืน: กลับมาแบบปิดขาย ให้แอดมินตรวจก่อนเปิดเอง */
  async restoreVariant(v: { id: string; code: string }) {
    return this.renameVariant(v.id, v.code.slice(REMOVED_PREFIX.length));
  },

  /** เปลี่ยน code + ปิดขายในคำสั่งเดียว · ยาวเกิน 40 หรือซ้ำในสินค้าเดียวกัน = เติมท้ายสุ่ม */
  async renameVariant(id: string, code: string) {
    const unique = () => `${code.slice(0, 33)}_${crypto.randomUUID().slice(0, 6)}`;
    const save = (next: string) =>
      db().from('product_variants').update({ code: next, active: false }).eq('id', id).select('code').single();
    let res = await save(code.length > 40 ? unique() : code);
    if (res.error?.code === PG_UNIQUE) res = await save(unique());
    return (unwrap(res, 'ตัวเลือกสินค้า') as { code: string }).code;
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
