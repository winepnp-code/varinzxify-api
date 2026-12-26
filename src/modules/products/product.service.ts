import type { Actor } from '../../common/guards/actor.guard';
import { errors, pageMeta } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { cached, invalidate } from '../../shared/cache/cache';

import {
  type ProductListQuery,
  productListQuery,
  type ProductUpsert,
  productOrderReset,
  productReorder,
  productUpsert,
} from './dtos/product.dto';
import { z } from 'zod';

import { storefrontClearance } from './clearance';
import { productPermissions } from './product.permissions';
import { productRepository } from './product.repository';
import { isRemovedVariant } from './removed-variant';

const TTL = 60;

/**
 * สินค้าลดราคาทุกชนิดในร้าน (แอป/เกม/ฟอนต์ ...) → แถว "ดีลพิเศษวันนี้" หน้าแรก (homeShelves)
 *   ราคาลดคิดหลังดึงรายการ (product.repository.ts list onSale) → ไล่ดูทุกหน้า ไม่ใช่แค่ 24 ตัวแรก
 *   จำกัด 10 หน้า (600 สินค้า) กันร้านใหญ่ช้า · ผลถูกแคชพร้อม homeShelves
 */
async function allOnSale() {
  const items: Awaited<ReturnType<typeof productRepository.list>>['items'] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await productRepository.list(productListQuery.parse({ onSale: true, page, pageSize: 60 }));
    items.push(...res.items);
    if (page * 60 >= res.total) break;
  }
  return { items };
}

/**
 * Section "ของพร้อมส่ง จัดเต็ม": สินค้าที่ค้างสต๊อกมากสุดขึ้นก่อน (นับรวมทุกแพ็กเกจ)
 * ข้อมูล ← clearance.ts ← ฐานข้อมูล clearance_list() · ปิดระบบในหลังบ้าน = ว่าง (Section ซ่อนเอง)
 */
async function clearanceShelf() {
  const { live, settings } = await storefrontClearance();
  const stuck = new Map<string, number>();
  for (const r of live.values())
    stuck.set(r.product_id, (stuck.get(r.product_id) ?? 0) + r.stuck_units);
  const ids = [...stuck.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, settings.max_items)
    .map(([id]) => id);
  return productRepository.byIds(ids);
}

export const productService = {
  async list(input: Partial<Record<keyof ProductListQuery, unknown>>) {
    const query = productListQuery.parse(input);
    // ไม่ cache ผลค้นหาอิสระ (q) เพื่อไม่ให้ key บวม
    const load = () => productRepository.list(query);
    const { items, total } = query.q
      ? await load()
      : await cached(`catalog:v1:list:${JSON.stringify(query)}`, TTL, load);
    return { items, meta: pageMeta(query, total) };
  },

  async getBySlug(slug: string) {
    const product = await cached(`catalog:v1:product:${slug}`, TTL, () =>
      productRepository.getBySlug(slug),
    );
    if (!product) throw errors.notFound('สินค้า');
    return product;
  },

  /** สินค้าสำหรับ Section หน้าแรก */
  homeShelves() {
    return cached('catalog:v1:home-shelves', TTL, async () => {
      const [featured, bestSellers, newArrivals, onSale, clearance, flashSaleEndsAt] =
        await Promise.all([
          productRepository.list(
            productListQuery.parse({ featured: true, sort: 'manual', pageSize: 8 }),
          ),
          productRepository.list(
            productListQuery.parse({ sort: 'popular', pageSize: 8 }),
          ),
          productRepository.list(
            productListQuery.parse({ sort: 'newest', pageSize: 8 }),
          ),
          allOnSale(),
          clearanceShelf(),
          productRepository.flashSaleEndsAt(),
        ]);
      // แอดมินตั้งจำนวนการ์ดดีลได้ 1–20 (home_design.deals) → ส่ง 24 เผื่อหน้าเว็บกรองช่องทางที่ปิด
      const specialOffers = onSale.items.slice(0, 24);
      // เวลาจบดีลจริงต่อสินค้า (จากโปรโมชันที่ผูกแพ็กเกจ) → นับถอยหลังบนการ์ดดีล
      const dealEndsAt = await productRepository.dealEndsByProduct(specialOffers.map((p) => p.id));
      return {
        featured: featured.items,
        bestSellers: bestSellers.items,
        newArrivals: newArrivals.items,
        specialOffers,
        flashSaleEndsAt,
        dealEndsAt,
        clearance,
      };
    });
  },

  async upsert(actor: Actor | null, input: unknown, id?: string, syncPrices?: ReadonlyMap<string,number>) {
    productPermissions.manage(actor);
    const data: ProductUpsert = productUpsert.parse(input);
    const savedId = await productRepository.upsert(data, id, syncPrices);
    await invalidate('catalog:v1:*'); // หน้าร้านเห็นข้อมูลใหม่โดยไม่ต้อง deploy
    return { id: savedId };
  },

  /** รายการสำหรับหน้าต่างจัดลำดับ · ไม่ส่งหมวด = สินค้าแนะนำหน้าแรก */
  async orderList(actor: Actor | null, category?: string) {
    productPermissions.manage(actor);
    return productRepository.orderList(category ? z.uuid().parse(category) : null);
  },

  async reorder(actor: Actor | null, input: unknown) {
    const { userId } = productPermissions.manage(actor);
    const { ids, category_id } = productReorder.parse(input);
    try {
      await productRepository.reorder(ids, category_id, userId);
    } finally {
      await invalidate('catalog:v1:*'); // บันทึกได้บางส่วนก็ต้องล้างแคช หน้าร้านจะได้ตรงกับฐานข้อมูล
    }
    return { ok: true };
  },

  /** กลับไปเรียงตามยอดขาย: ล้างลำดับที่จัดเองของกลุ่มเดียว */
  async resetOrder(actor: Actor | null, input: unknown) {
    productPermissions.manage(actor);
    await productRepository.resetOrder(productOrderReset.parse(input).category_id);
    await invalidate('catalog:v1:*');
    return { ok: true };
  },

  /** ปุ่ม «ลบ» ของตัวเลือก (product-editor.tsx) → deleted = ลบถาวร · hidden = มีประวัติ จึงปิดขายและซ่อน */
  async removeVariant(actor: Actor | null, id: string) {
    const a = productPermissions.manage(actor);
    const v = await productRepository.variantForRemoval(z.uuid().parse(id));
    if (isRemovedVariant(v)) return { result: 'hidden' as const };
    if (v.managed)
      throw errors.unprocessable('variant_managed', 'ตัวเลือกนี้เชื่อมกับระบบอื่นอยู่ ลบไม่ได้ ให้ปิดขายแทน');
    if (!v.others)
      throw errors.unprocessable('last_variant', 'ต้องเหลือตัวเลือกอย่างน้อย 1 ตัว ถ้าไม่ขายแล้วให้เก็บถาวรทั้งสินค้า');
    const result = await productRepository.removeVariant(v);
    logger.info('product.variant_removed', { actor: a.userId, variant: id, result });
    await invalidate('catalog:v1:*');
    return { result };
  },

  async restoreVariant(actor: Actor | null, id: string) {
    const a = productPermissions.manage(actor);
    const v = await productRepository.variantForRemoval(z.uuid().parse(id));
    // ส่ง code ปัจจุบันกลับไป (อาจถูกเติมท้ายเพราะซ้ำ) → หน้าแก้ไขสินค้าใช้ตอนบันทึก
    const code = isRemovedVariant(v) ? await productRepository.restoreVariant(v) : v.code;
    logger.info('product.variant_restored', { actor: a.userId, variant: id });
    return { code };
  },

  async archive(actor: Actor | null, id: string) {
    productPermissions.manage(actor);
    await productRepository.archive(id);
    await invalidate('catalog:v1:*');
  },
};
