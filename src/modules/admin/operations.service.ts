import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import {
  errors,
  fromDbError,
  pageMeta,
  paginationSchema,
  rangeOf,
  unwrap,
} from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { invalidate } from '../../shared/cache/cache';
import { sendOrderReceipt } from '../../shared/mail/email.service';
import { oneGameDelivery } from '../orders/game-delivery';
import { isRemovedVariant, REMOVED_PREFIX } from '../products/removed-variant';
import { spentByUser } from '../users/user.service';

import { toCsv } from './csv';
import { assertUploadSpace } from './storage.service';
import { assertUploadedFile } from '../../shared/security/upload-check';

const term = (q: unknown) =>
  typeof q === 'string'
    ? q
        .replace(/[%,()*\\:."']/g, ' ')
        .trim()
        .slice(0, 60)
    : '';
const IMAGE_EXT: Record<string, string> = {
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};
const dateRange = z.object({ from: z.iso.date(), to: z.iso.date() });

/** ตัวกรองรายการสินค้าหลังบ้าน (productsList) · ค่าที่ไม่รู้จัก = ไม่กรอง */
const productFilter = z.object({
  group: z.enum(['app', 'wepay']).optional().catch(undefined),
  kind: z.enum(['app', 'game', 'mobile', 'card', 'bill']).optional().catch(undefined),
  status: z.enum(['active', 'draft', 'out_of_stock', 'archived']).optional().catch(undefined),
  category: z.uuid().optional().catch(undefined),
  stock: z.enum(['in', 'out']).optional().catch(undefined),
});
type ProductListRow = {
  id: string;
  slug: string;
  name: string;
  kind: string;
  status: string;
  is_featured: boolean;
  sold_count: number;
  rating_avg: number | null;
  updated_at: string;
  category: { name: string } | null;
  images: { storage_path: string; sort: number }[];
  variants: {
    id: string;
    code: string;
    name: string;
    sale_price_satang: number;
    active: boolean;
    sort: number;
    delivery_mode: string;
    form_template_id: string | null;
  }[];
};

/** จำนวนพร้อมขายของแต่ละตัวเลือก ← view variant_stock · ข้ามสินค้าที่ส่งผ่าน wePAY ล้วน (ไม่มีสต๊อกให้นับ) */
async function stockByVariant(rows: ProductListRow[]) {
  const ids = rows
    .filter((r) => r.variants.some((v) => v.delivery_mode !== 'provider'))
    .map((r) => r.id);
  const out = new Map<string, number | null>();
  // แบ่งทีละ 50 สินค้า กัน URL ยาวเกินและผลลัพธ์เกินเพดานต่อครั้ง
  for (let i = 0; i < ids.length; i += 50) {
    const part = unwrap(
      await db()
        .from('variant_stock')
        .select('variant_id, available')
        .in('product_id', ids.slice(i, i + 50)),
    ) as { variant_id: string; available: number | null }[];
    for (const s of part) out.set(s.variant_id, s.available);
  }
  return out;
}

/**
 * งานหลังบ้านเฉพาะทาง (นอกเหนือ CRUD ทั่วไป) — ทุกฟังก์ชันตรวจสิทธิ์ก่อน
 */
export const opsService = {
  /* ------------------------------ สินค้า */
  /**
   * รายการสินค้าหลังบ้าน (ไม่รวมฟอนต์ ซึ่งจัดการที่ /admin/fonts)
   *   group=app   → หน้า /admin/products/apps  (แอปพรีเมียม = products.kind 'app')
   *   group=wepay → หน้า /admin/products/wepay (มีตัวเลือกที่ผูกรหัส wepay.*) กรองย่อยด้วย kind
   *   ไม่ใส่ group → หน้า /admin/products (ทั้งหมด)
   * ตัวกรองอื่น: status · category (id หมวด) · stock=in|out · q
   */
  async productsList(actor: Actor | null, params: Record<string, unknown>) {
    requirePermission(actor, 'products.manage');
    const page = paginationSchema.parse({ pageSize: 25, ...params });
    const f = productFilter.parse(params);
    const wepay = f.group === 'wepay';
    let q = db()
      .from('products')
      .select(
        `id, slug, name, kind, status, is_featured, sold_count, rating_avg, sort, updated_at,
        category:categories(name),
        images:product_images(storage_path, sort),
        variants:product_variants(id, code, name, sale_price_satang, active, sort, delivery_mode, form_template_id)
        ${wepay ? ', wepay:product_variants!inner(id)' : ''}`,
        { count: 'exact' },
      )
      .neq('kind', 'font')
      .order('sort')
      .order('name')
      .order('id');
    if (f.group === 'app') q = q.eq('kind', 'app');
    if (wepay) q = q.like('wepay.provider_sku', 'wepay.%');
    if (f.kind) q = q.eq('kind', f.kind);
    if (f.category) q = q.eq('category_id', f.category);
    if (f.status) q = q.eq('status', f.status);
    // หน้าแยกหมวด: ของที่เก็บถาวรแล้วไม่โชว์ ต้องเลือกสถานะ «เก็บถาวร» เอง
    else if (f.group) q = q.neq('status', 'archived');
    const t = term(params.q);
    if (t) q = q.or(`name.ilike.%${t}%,slug.ilike.%${t}%`);
    // กรองตามสต๊อกต้องนับสต๊อกก่อนแล้วค่อยแบ่งหน้า (สต๊อกอยู่ใน view variant_stock)
    const [from, to] = f.stock ? [0, 999] : rangeOf(page);
    const { data, error, count } = await q.range(from, to);
    if (error) throw error;

    const rows = (data ?? []) as unknown as ProductListRow[];
    const stock = await stockByVariant(rows);
    const items = rows.map(({ images, variants, ...r }) => {
      const list = variants
        .filter((v) => !isRemovedVariant(v))
        .sort((a, b) => a.sort - b.sort)
        // available: null = ไม่นับสต๊อก (ส่งเอง/wePAY)
        .map((v) => ({ ...v, available: stock.get(v.id) ?? null }));
      return {
        id: r.id,
        slug: r.slug,
        name: r.name,
        kind: r.kind,
        status: r.status,
        is_featured: r.is_featured,
        sold_count: r.sold_count,
        rating_avg: r.rating_avg,
        updated_at: r.updated_at,
        category: r.category,
        image_path:
          [...images].sort((a, b) => a.sort - b.sort)[0]?.storage_path ?? null,
        variants: list,
        // มีของ = มีตัวเลือกที่เปิดขายและยังไม่หมด อย่างน้อย 1 ตัว
        in_stock:
          r.status !== 'out_of_stock' &&
          list.some((v) => v.active && (v.available === null || v.available > 0)),
      };
    });
    if (!f.stock) return { items, meta: pageMeta(page, count ?? 0) };
    const matched = items.filter((i) => i.in_stock === (f.stock === 'in'));
    const [start, end] = rangeOf(page);
    return {
      items: matched.slice(start, end + 1),
      meta: pageMeta(page, matched.length),
    };
  },

  async productDetail(actor: Actor | null, id: string) {
    requirePermission(actor, 'products.manage');
    const [found, stock] = await Promise.all([
      db()
        .from('products')
        .select(
          '*, variants:product_variants(*), images:product_images(id, storage_path, alt, sort)',
        )
        .eq('id', id)
        .single(),
      db().from('variant_stock').select('variant_id, available').eq('product_id', id),
    ]);
    const product = unwrap(found, 'สินค้า') as Record<string, unknown> & {
      variants: (Record<string, unknown> & { id: string; sort: number })[];
      images: {
        id: string;
        storage_path: string;
        alt: string | null;
        sort: number;
      }[];
    };
    const available = new Map(
      ((stock.data ?? []) as { variant_id: string; available: number | null }[]).map((s) => [s.variant_id, s.available]),
    );
    return Object.assign(product, {
      // เรียงตามลำดับที่แอดมินลากไว้ + จำนวนพร้อมขาย (null = ไม่นับสต๊อก) · removed = ลบแล้วแต่มีประวัติ
      variants: product.variants
        .sort((a, b) => a.sort - b.sort)
        .map((v): Record<string, unknown> => ({ ...v, available: available.get(v.id) ?? null, removed: isRemovedVariant(v) })),
    });
  },

  async productImageUpload(
    actor: Actor | null,
    productId: string,
    contentType: string,
  ) {
    requirePermission(actor, 'products.manage');
    const ext = IMAGE_EXT[contentType];
    if (!ext) throw errors.badRequest('รองรับ WEBP, AVIF, PNG, JPG');
    await assertUploadSpace(); // พื้นที่เต็ม → 422 storage_full (storage.service.ts)
    const path = `${productId}/${crypto.randomUUID()}.${ext}`;
    const res = await db()
      .storage.from('product-images')
      .createSignedUploadUrl(path);
    if (res.error) throw res.error;
    return { path, token: res.data.token };
  },

  async productImageAttach(
    actor: Actor | null,
    productId: string,
    path: string,
    alt?: string,
  ) {
    requirePermission(actor, 'products.manage');
    if (path.startsWith('library/')) {
      unwrap(await db().from('shop_media').select('path').eq('path',path).single(),'รูปในคลัง');
    } else if (!path.startsWith(`${productId}/`)) throw errors.forbidden();
    else await assertUploadedFile('product-images', path); // ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (shared/security/upload-check.ts)
    unwrap(
      await db()
        .from('product_images')
        .insert({ product_id: productId, storage_path: path, alt: alt ?? null })
        .select('id')
        .single(),
    );
    await invalidate('catalog:v1:*');
  },

  async productImageRemove(actor: Actor | null, imageId: string) {
    requirePermission(actor, 'products.manage');
    const img = unwrap(
      await db()
        .from('product_images')
        .delete()
        .eq('id', imageId)
        .select('storage_path')
        .single(),
      'รูป',
    ) as { storage_path: string };
    if (!img.storage_path.startsWith('library/'))
      await db().storage.from('product-images').remove([img.storage_path]);
    await invalidate('catalog:v1:*');
  },

  /** เปิดขาย / ซ่อนสินค้า (ซ่อน = draft: ลูกค้าไม่เห็นและสั่งซื้อไม่ได้) */
  async setProductStatus(actor: Actor | null, id: string, status: unknown) {
    requirePermission(actor, 'products.manage');
    const value = z.enum(['active', 'draft', 'out_of_stock']).parse(status);
    const row = unwrap(
      await db()
        .from('products')
        .update({ status: value })
        .eq('id', id)
        .neq('status', 'archived')
        .select('id, status')
        .single(),
      'สินค้า',
    );
    await invalidate('catalog:v1:*');
    return row as unknown as { id: string; status: string };
  },

  /** เปิดขาย / ซ่อนแพ็กเกจเดียว */
  async setVariantActive(actor: Actor | null, id: string, active: unknown) {
    requirePermission(actor, 'products.manage');
    const row = unwrap(
      await db()
        .from('product_variants')
        .update({ active: z.boolean().parse(active) })
        .eq('id', id)
        // ตัวที่ลบแล้วต้องกู้คืนก่อน (product.service.ts restoreVariant)
        .not('code', 'like', `${REMOVED_PREFIX}%`)
        .select('id, active')
        .single(),
      'แพ็กเกจ',
    );
    await invalidate('catalog:v1:*');
    return row as unknown as { id: string; active: boolean };
  },

  /** URL อัปโหลดรูปโลโก้/favicon/แบนเนอร์ (ฝั่งเว็บย่อเป็น WebP ก่อนอัปโหลด) */
  async assetUpload(actor: Actor | null, kind: unknown, contentType: string) {
    const k = z.enum(['branding', 'banner', 'library']).parse(kind);
    const owner = requirePermission(
      actor,
      k === 'library' ? 'products.manage' : k === 'branding' ? 'settings.manage' : 'content.manage',
    );
    const ext = IMAGE_EXT[contentType];
    if (!ext) throw errors.badRequest('รองรับ WEBP, AVIF, PNG, JPG');
    await assertUploadSpace(); // พื้นที่เต็ม → 422 storage_full (storage.service.ts)
    const prefix = k === 'library' ? `library/${owner.userId}` : k === 'branding' ? 'branding' : 'banners';
    const path = `${prefix}/${crypto.randomUUID()}.${ext}`;
    const res = await db()
      .storage.from('product-images')
      .createSignedUploadUrl(path);
    if (res.error) throw res.error;
    return { path, token: res.data.token };
  },

  /* ------------------------------ สต๊อก */
  async inventoryOverview(actor: Actor | null) {
    requirePermission(actor, 'inventory.manage');
    const rows = unwrap(await db().rpc('inventory_overview')) as {
      variant_id: string;
      product_name: string;
      variant_name: string;
      delivery_mode: string;
      available: number | null;
      reserved: number;
      delivered: number;
      low_stock_threshold: number;
      active: boolean;
    }[];
    const templates = unwrap(
      await db()
        .from('product_variants')
        .select('id, delivery_template')
        .not('delivery_template', 'is', null),
    );
    const byId = new Map(
      templates.map((row) => [
        row.id,
        row.delivery_template as import('../inventory/dtos/delivery-template').DeliveryTemplate,
      ]),
    );
    return rows.map((row) => ({
      ...row,
      delivery_template: byId.get(row.variant_id) ?? null,
    }));
  },

  async setStockCounter(
    actor: Actor | null,
    variantId: string,
    value: number | null,
  ) {
    requirePermission(actor, 'inventory.manage');
    if (
      value !== null &&
      (!Number.isInteger(value) || value < 0 || value > 1_000_000)
    )
      throw errors.badRequest('จำนวนไม่ถูกต้อง');
    unwrap(
      await db()
        .from('product_variants')
        .update({ stock_counter: value })
        .eq('id', variantId)
        .neq('delivery_mode', 'inventory')
        .select('id')
        .single(),
      'แพ็กเกจ',
    );
    await invalidate('catalog:v1:*');
  },

  async voidAvailableStock(
    actor: Actor | null,
    variantId: string,
    count: number,
  ) {
    requirePermission(actor, 'inventory.manage');
    const { data } = await db()
      .from('inventory')
      .select('id')
      .eq('variant_id', variantId)
      .eq('status', 'available')
      .order('created_at', { ascending: false })
      .limit(Math.min(count, 500));
    const ids = ((data ?? []) as { id: string }[]).map((r) => r.id);
    if (ids.length)
      await db()
        .from('inventory')
        .update({ status: 'void' })
        .in('id', ids)
        .eq('status', 'available');
    return { voided: ids.length };
  },

  /* ------------------------------ คำสั่งซื้อ */
  async orderDetail(actor: Actor | null, id: string) {
    requirePermission(actor, 'orders.manage');
    const order = unwrap(
      await db()
        .from('orders')
        .select(
          `*, customer:profiles(customer_code, display_name),
          items:order_items(id, quantity, unit_price_satang, unit_cost_satang, player_uid, player_server, delivered_at, delivery_note, delivery_mode_snapshot,
            game_delivery:game_delivery_jobs(status, attempts, provider_reference, review_reason),
            variant:product_variants(name, delivery_mode, product:products(name,kind))),
          payments(id, method, provider, provider_charge_id, status, amount_satang, created_at,
            slips:payment_slips(id, status, storage_path, auto_verified, review_reason, verify_result, created_at)),
          history:order_status_history(from_status, to_status, note, created_at)`,
        )
        .eq('id', id)
        .single(),
      'คำสั่งซื้อ',
    ) as Record<string, unknown> & { items: Record<string, unknown>[] };
    return {
      ...order,
      items: order.items.map((item) => ({
        ...item,
        game_delivery: oneGameDelivery(item.game_delivery),
      })),
    };
  },

  async cancelOrder(actor: Actor | null, id: string) {
    requirePermission(actor, 'orders.manage');
    const ok = unwrap(
      await db().rpc('release_order_stock', {
        p_order: id,
        p_status: 'cancelled',
      }),
    ) as boolean;
    if (!ok) throw errors.conflict('not_pending', 'ยกเลิกได้เฉพาะคำสั่งซื้อที่รอชำระ');
  },

  async resendReceipt(actor: Actor | null, id: string) {
    requirePermission(actor, 'orders.manage');
    const o = (await this.orderDetail(actor, id)) as unknown as {
      id: string;
      order_no: string;
      email: string;
      amount_satang: number;
      paid_at: string | null;
      items: {
        quantity: number;
        variant: { name: string; product: { name: string } };
      }[];
    };
    if (!o.paid_at) throw errors.conflict('not_paid', 'คำสั่งซื้อยังไม่ชำระเงิน');
    await sendOrderReceipt({
      to: o.email,
      orderNo: o.order_no,
      orderId: `${o.id}/resend-${Date.now()}`,
      amountSatang: o.amount_satang,
      items: o.items.map((i) => ({
        name: `${i.variant.product.name} · ${i.variant.name}`,
        quantity: i.quantity,
      })),
    });
  },

  async exportOrders(actor: Actor | null, params: Record<string, unknown>) {
    requirePermission(actor, 'orders.manage');
    const { from, to } = dateRange.parse(params);
    const { data, error } = await db()
      .from('orders')
      .select(
        'order_no, created_at, paid_at, status, email, payment_method, subtotal_satang, discount_satang, amount_satang',
      )
      .gte('created_at', `${from}T00:00:00+07:00`)
      .lte('created_at', `${to}T23:59:59+07:00`)
      .order('created_at')
      .limit(10_000);
    if (error) throw error;
    const rows = (data ?? []).map((r) => ({
      ...r,
      subtotal: (r as { subtotal_satang: number }).subtotal_satang / 100,
      discount: (r as { discount_satang: number }).discount_satang / 100,
      amount: (r as { amount_satang: number }).amount_satang / 100,
    }));
    return toCsv(rows, [
      { name: 'order_no', label: 'เลขคำสั่งซื้อ' },
      { name: 'created_at', label: 'สร้างเมื่อ' },
      { name: 'paid_at', label: 'ชำระเมื่อ' },
      { name: 'status', label: 'สถานะ' },
      { name: 'email', label: 'อีเมล' },
      { name: 'payment_method', label: 'ช่องทาง' },
      { name: 'subtotal', label: 'ยอดสินค้า' },
      { name: 'discount', label: 'ส่วนลด' },
      { name: 'amount', label: 'ยอดชำระ' },
    ]);
  },

  /* ------------------------------ ชำระเงิน */
  async slipQueue(
    actor: Actor | null,
    status: 'pending' | 'approved' | 'rejected' = 'pending',
  ) {
    requirePermission(actor, 'payments.manage');
    return unwrap(
      await db()
        .from('payment_slips')
        .select(
          'id, status, storage_path, declared_amount_satang, verified_amount_satang, auto_verified, review_reason, verify_provider, created_at, payment:payments(id, amount_satang, order:orders(id, order_no, email, status))',
        )
        .eq('status', status)
        .order('created_at', { ascending: status === 'pending' })
        .limit(100),
    ) as unknown as {
      id: string;
      status: string;
      storage_path: string;
      declared_amount_satang: number;
      verified_amount_satang: number | null;
      auto_verified: boolean;
      review_reason: string | null;
      verify_provider: string | null;
      created_at: string;
      payment: {
        id: string;
        amount_satang: number;
        order: { id: string; order_no: string; email: string; status: string };
      };
    }[];
  },

  /* ------------------------------ ลูกค้า */
  async customerDetail(actor: Actor | null, id: string) {
    requirePermission(actor, 'customers.read');
    const [profile, orders, roles, membership, spent, coupons] = await Promise.all([
      db().from('profiles').select('*').eq('id', id).single(),
      db()
        .from('orders')
        .select('id, order_no, status, amount_satang, created_at')
        .eq('user_id', id)
        .order('created_at', { ascending: false })
        .limit(20),
      db().from('user_roles').select('role_code').eq('user_id', id),
      db()
        .from('user_memberships')
        .select('expires_at, plan:membership_plans(name)')
        .eq('user_id', id)
        .order('expires_at', { ascending: false, nullsFirst: true })
        .limit(1),
      spentByUser([id]),
      db()
        .from('coupon_usages')
        .select('id, discount_satang, used_at, coupon:coupons(code)')
        .eq('user_id', id)
        .order('used_at', { ascending: false })
        .limit(5),
    ]);
    return {
      profile: unwrap(profile, 'สมาชิก') as Record<string, unknown>,
      spent: spent.get(id) ?? { total: 0, count: 0 },
      orders: (orders.data ?? []) as {
        id: string;
        order_no: string;
        status: string;
        amount_satang: number;
        created_at: string;
      }[],
      roles: ((roles.data ?? []) as { role_code: string }[]).map(
        (r) => r.role_code,
      ),
      membership: (membership.data?.[0] ?? null) as {
        expires_at: string | null;
        plan: { name: string };
      } | null,
      // คูปองที่ใช้ล่าสุด · null = โหลดไม่ได้ (หน้าเว็บบอกว่าโหลดไม่ได้ ไม่แสดงว่าไม่เคยใช้)
      coupons: (coupons.error ? null : coupons.data) as unknown as
        | {
            id: string;
            discount_satang: number;
            used_at: string;
            coupon: { code: string } | null;
          }[]
        | null,
    };
  },

  async adjustStars(
    actor: Actor | null,
    userId: string,
    delta: number,
    note: string,
  ) {
    requirePermission(actor, 'rewards.manage');
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 10_000)
      throw errors.badRequest('จำนวนดาวไม่ถูกต้อง');
    if (note.trim().length < 3) throw errors.badRequest('กรุณาระบุเหตุผล');
    const ref = crypto.randomUUID(); // ledger ต้องมี ref ไม่ซ้ำต่อการปรับหนึ่งครั้ง
    const { error } = await db().rpc('stars_apply', {
      p_user: userId,
      p_delta: delta,
      p_reason: 'adjust',
      p_ref: ref,
    });
    if (error) throw fromDbError(error) ?? error;
  },

  /* ------------------------------ รีวิว / ซัพพอร์ต / แลกรางวัล / แนะนำเพื่อน / แพ็กเกจ */
  reviewsQueue: async (actor: Actor | null, status = 'pending') => {
    requirePermission(actor, 'reviews.moderate');
    return unwrap(
      await db()
        .from('reviews')
        .select(
          'id, rating, body, status, reply, replied_at, pinned, created_at, product:products(name), customer:profiles!reviews_user_id_fkey(customer_code), images:review_images(storage_path)',
        )
        .eq('status', status)
        .order('pinned', { ascending: false })
        .order('created_at', { ascending: status === 'pending' })
        .limit(100),
    );
  },

  ticketsList: async (actor: Actor | null, params: Record<string, unknown>) => {
    requirePermission(actor, 'support.manage');
    const page = paginationSchema.parse({ pageSize: 25, ...params });
    const claimJoin =
      params.type === 'warranty' ? 'warranty_claims!inner' : 'warranty_claims';
    let q = db()
      .from('support_tickets')
      .select(
        `id, ticket_no, subject, status, email, created_at, updated_at, claim:${claimJoin}(id, status)`,
        { count: 'exact' },
      )
      .order('updated_at', { ascending: false })
      .range(...rangeOf(page));
    if (typeof params.status === 'string' && params.status)
      q = q.eq('status', params.status);
    const { data, error, count } = await q;
    if (error) throw error;
    return { items: data ?? [], meta: pageMeta(page, count ?? 0) };
  },

  ticketDetail: async (actor: Actor | null, id: string) => {
    requirePermission(actor, 'support.manage');
    return unwrap(
      await db()
        .from('support_tickets')
        .select(
          '*, messages:support_messages(id, body, is_staff, attachment_path, created_at), claim:warranty_claims(id, status, resolution_note, order_item_id)',
        )
        .eq('id', id)
        .single(),
      'รายการแจ้งปัญหา',
    ) as Record<string, unknown>;
  },

  setTicketStatus: async (actor: Actor | null, id: string, status: string) => {
    requirePermission(actor, 'support.manage');
    const s = z
      .enum(['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'])
      .parse(status);
    unwrap(
      await db()
        .from('support_tickets')
        .update({ status: s })
        .eq('id', id)
        .select('id')
        .single(),
    );
  },

  redemptionsList: async (actor: Actor | null, status = 'pending') => {
    requirePermission(actor, 'rewards.manage');
    return unwrap(
      await db()
        .from('redemptions')
        .select(
          'id, stars_spent, status, created_at, reward:rewards(name), customer:profiles(customer_code, display_name)',
        )
        .eq('status', status)
        .order('created_at')
        .limit(200),
    );
  },

  setRedemptionStatus: async (
    actor: Actor | null,
    id: string,
    status: 'fulfilled' | 'cancelled',
  ) => {
    requirePermission(actor, 'rewards.manage');
    if (status === 'cancelled') {
      const ok = unwrap(
        await db().rpc('cancel_redemption', { p_id: id }),
      ) as boolean;
      if (!ok) throw errors.conflict('not_pending', 'รายการนี้ดำเนินการไปแล้ว');
      return;
    }
    unwrap(
      await db()
        .from('redemptions')
        .update({ status })
        .eq('id', id)
        .eq('status', 'pending')
        .select('id')
        .single(),
      'รายการแลก',
    );
  },

  referralsList: async (actor: Actor | null) => {
    requirePermission(actor, 'promotions.manage');
    return unwrap(
      await db()
        .from('referrals')
        .select(
          'id, created_at, rewarded_at, referrer:profiles!referrals_referrer_id_fkey(customer_code), referee:profiles!referrals_referee_id_fkey(customer_code)',
        )
        .order('created_at', { ascending: false })
        .limit(200),
    );
  },

  subscriptionsList: async (
    actor: Actor | null,
    params: Record<string, unknown>,
  ) => {
    requirePermission(actor, 'orders.manage');
    const page = paginationSchema.parse({ pageSize: 50, ...params });
    let q = db()
      .from('subscriptions')
      .select(
        'id, starts_at, expires_at, status, customer:profiles(customer_code), variant:product_variants(name, product:products(name))',
        { count: 'exact' },
      )
      .order('expires_at')
      .range(...rangeOf(page));
    if (params.expiring === '1')
      q = q
        .eq('status', 'active')
        .lte('expires_at', new Date(Date.now() + 7 * 86_400_000).toISOString());
    const { data, error, count } = await q;
    if (error) throw error;
    return { items: data ?? [], meta: pageMeta(page, count ?? 0) };
  },

  /* ------------------------------ แจ้งเตือน */
  async broadcast(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'notifications.manage');
    const d = z
      .object({
        audience: z.enum(['all', 'vip', 'customer']),
        customer_code: z.string().trim().optional(),
        title: z.string().trim().min(3).max(120),
        body: z.string().trim().max(500).optional(),
        link: z
          .string()
          .trim()
          .max(300)
          .refine((v) => !v || v.startsWith('/'), 'ลิงก์ต้องเป็น path ภายในเว็บ')
          .optional(),
      })
      .parse(input);
    let ids: string[] = [];
    if (d.audience === 'customer') {
      const { data } = await db()
        .from('profiles')
        .select('id')
        .eq('customer_code', d.customer_code ?? '')
        .maybeSingle();
      if (!data) throw errors.notFound('สมาชิก');
      ids = [(data as { id: string }).id];
    } else if (d.audience === 'vip') {
      const { data } = await db()
        .from('user_memberships')
        .select('user_id')
        .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`);
      ids = [
        ...new Set(
          ((data ?? []) as { user_id: string }[]).map((r) => r.user_id),
        ),
      ];
    } else {
      for (let from = 0; ; from += 1000) {
        const { data } = await db()
          .from('profiles')
          .select('id')
          .range(from, from + 999);
        const batch = ((data ?? []) as { id: string }[]).map((r) => r.id);
        ids.push(...batch);
        if (batch.length < 1000) break;
      }
    }
    for (let i = 0; i < ids.length; i += 1000) {
      await db()
        .from('notifications')
        .insert(
          ids.slice(i, i + 1000).map((user_id) => ({
            user_id,
            type: 'broadcast',
            title: d.title,
            body: d.body ?? null,
            link: d.link ?? null,
          })),
        );
    }
    return { sent: ids.length };
  },

  /* ------------------------------ รายงาน */
  async salesReport(actor: Actor | null, params: Record<string, unknown>) {
    const a = requirePermission(actor, 'reports.read');
    const { from, to } = dateRange.parse(params);
    const [daily, products] = await Promise.all([
      db().rpc('report_sales_daily', { p_from: from, p_to: to }),
      db().rpc('report_products', { p_from: from, p_to: to }),
    ]);
    const showCost = a.permissions.has('reports.financial');
    const strip = <T extends { cost_satang?: number }>(r: T) =>
      showCost ? r : { ...r, cost_satang: null };
    return {
      daily: (
        unwrap(daily) as {
          day: string;
          orders: number;
          items: number;
          sales_satang: number;
          discount_satang: number;
          cost_satang: number;
        }[]
      ).map(strip),
      products: (
        unwrap(products) as {
          product_name: string;
          variant_name: string;
          quantity: number;
          sales_satang: number;
          cost_satang: number;
        }[]
      ).map(strip),
      showCost,
    };
  },

  /**
   * แถบสรุปยอดขาย 4 ช่องบนหน้ารายงาน (/admin/reports → GET /admin/reports/periods)
   * วันนี้ / สัปดาห์นี้ (เริ่มวันจันทร์ เหมือน Dashboard) / เดือนนี้ / สะสมทั้งหมด ตามเวลาไทย
   * ใช้ report_sales_daily ตัวเดียวกับรายงาน (นับเฉพาะออเดอร์ที่ชำระแล้ว ไม่รวมทดสอบ) เรียกครั้งเดียวตั้งแต่วันแรกของร้าน
   */
  async salesPeriods(actor: Actor | null) {
    requirePermission(actor, 'reports.read');
    const today = new Date().toLocaleDateString('sv-SE', {
      timeZone: 'Asia/Bangkok',
    });
    const noon = new Date(`${today}T12:00:00Z`);
    // ถอยไปวันจันทร์ของสัปดาห์นี้ (getUTCDay: อาทิตย์ = 0)
    noon.setUTCDate(noon.getUTCDate() - ((noon.getUTCDay() + 6) % 7));
    const weekStart = noon.toISOString().slice(0, 10);
    const monthStart = `${today.slice(0, 8)}01`;
    const rows = unwrap(
      await db().rpc('report_sales_daily', {
        p_from: '2000-01-01',
        p_to: today,
      }),
    ) as { day: string; orders: number; sales_satang: number }[];
    const sum = (from: string) =>
      rows
        .filter((r) => r.day.slice(0, 10) >= from)
        .reduce(
          (a, r) => ({
            sales_satang: a.sales_satang + Number(r.sales_satang),
            orders: a.orders + Number(r.orders),
          }),
          { sales_satang: 0, orders: 0 },
        );
    return {
      today: { from: today, ...sum(today) },
      week: { from: weekStart, ...sum(weekStart) },
      month: { from: monthStart, ...sum(monthStart) },
      total: { from: rows[0]?.day.slice(0, 10) ?? today, ...sum('0000') },
      to: today,
    };
  },

  /* ------------------------------ พนักงานและสิทธิ์ */
  async staffList(actor: Actor | null) {
    requirePermission(actor, 'staff.manage');
    return unwrap(
      await db()
        .from('user_roles')
        .select(
          'user_id, role_code, granted_at, profile:profiles!user_roles_user_id_fkey(customer_code, display_name)',
        )
        // ลูกค้าและตัวแทน (reseller) ไม่ใช่พนักงาน
        .not('role_code', 'in', '(customer,reseller)')
        .order('granted_at'),
    ) as unknown as {
      user_id: string;
      role_code: string;
      granted_at: string;
      profile: { customer_code: string; display_name: string | null };
    }[];
  },

  async grantRoleByCode(
    actor: Actor | null,
    customerCode: string,
    role: 'admin' | 'secretary' | 'staff',
    grant: boolean,
  ) {
    const a = requirePermission(actor, 'staff.manage');
    if (grant && role === 'staff')
      throw errors.badRequest('กำหนดสิทธิ์หลังบ้านด้วยบทบาท Admin หรือเลขา');
    const { data } = await db()
      .from('profiles')
      .select('id')
      .eq('customer_code', customerCode.trim().toUpperCase())
      .maybeSingle();
    if (!data) throw errors.notFound('สมาชิก');
    const userId = (data as { id: string }).id;
    if (userId === a.userId) throw errors.badRequest('เปลี่ยนสิทธิ์ของตัวเองไม่ได้');
    if (grant)
      unwrap(
        await db()
          .from('user_roles')
          .upsert({ user_id: userId, role_code: role, granted_by: a.userId })
          .select('user_id'),
      );
    else
      unwrap(
        await db()
          .from('user_roles')
          .delete()
          .eq('user_id', userId)
          .eq('role_code', role)
          .select('user_id'),
      );
  },

  async permissionMatrix(actor: Actor | null) {
    requirePermission(actor, 'staff.manage');
    const [perms, rp] = await Promise.all([
      db().from('permissions').select('code, description').order('code'),
      db().from('role_permissions').select('role_code, permission_code'),
    ]);
    return {
      permissions: unwrap(perms) as { code: string; description: string }[],
      grants: unwrap(rp) as { role_code: string; permission_code: string }[],
    };
  },

  async setRolePermission(
    actor: Actor | null,
    role: string,
    permission: string,
    grant: boolean,
  ) {
    requirePermission(actor, 'staff.manage');
    const r = z.enum(['admin', 'secretary']).parse(role);
    if (permission === 'staff.manage')
      throw errors.badRequest('เฉพาะ Super Admin ที่จัดการสิทธิ์หลังบ้านได้');
    if (grant)
      unwrap(
        await db()
          .from('role_permissions')
          .upsert({ role_code: r, permission_code: permission })
          .select('role_code'),
      );
    else
      await db()
        .from('role_permissions')
        .delete()
        .eq('role_code', r)
        .eq('permission_code', permission);
  },
};
