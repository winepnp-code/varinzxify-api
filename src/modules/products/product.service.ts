import type { Actor } from '../../common/guards/actor.guard';
import { errors, pageMeta } from '../../common/http/http';
import { cached, invalidate } from '../../shared/cache/cache';

import {
  type ProductListQuery,
  productListQuery,
  type ProductUpsert,
  productUpsert,
} from './dtos/product.dto';
import { productPermissions } from './product.permissions';
import { productRepository } from './product.repository';

const TTL = 60;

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
      const [featured, bestSellers, newArrivals, onSale] = await Promise.all([
        productRepository.list(
          productListQuery.parse({ featured: true, pageSize: 8 }),
        ),
        productRepository.list(
          productListQuery.parse({ sort: 'popular', pageSize: 8 }),
        ),
        productRepository.list(
          productListQuery.parse({ sort: 'newest', pageSize: 8 }),
        ),
        productRepository.list(
          productListQuery.parse({ onSale: true, pageSize: 24 }),
        ),
      ]);
      return {
        featured: featured.items,
        bestSellers: bestSellers.items,
        newArrivals: newArrivals.items,
        specialOffers: onSale.items.slice(0, 8),
      };
    });
  },

  async upsert(actor: Actor | null, input: unknown, id?: string) {
    productPermissions.manage(actor);
    const data: ProductUpsert = productUpsert.parse(input);
    const savedId = await productRepository.upsert(data, id);
    await invalidate('catalog:v1:*'); // หน้าร้านเห็นข้อมูลใหม่โดยไม่ต้อง deploy
    return { id: savedId };
  },

  async archive(actor: Actor | null, id: string) {
    productPermissions.manage(actor);
    await productRepository.archive(id);
    await invalidate('catalog:v1:*');
  },
};
