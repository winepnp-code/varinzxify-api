import type { Product, ProductVariant } from '../../../database';

export interface ProductImage {
  storage_path: string;
  alt: string | null;
  width: number | null;
  height: number | null;
}

export interface ProductListItem extends Pick<
  Product,
  | 'id'
  | 'slug'
  | 'name'
  | 'short_description'
  | 'kind'
  | 'status'
  | 'rating_avg'
  | 'rating_count'
  | 'sold_count'
  | 'is_featured'
  | 'created_at'
> {
  category: { slug: string; name: string } | null;
  image: ProductImage | null;
  /** ราคาเริ่มต้น (แพ็กเกจที่ถูกที่สุด) */
  from_price_satang: number | null;
  original_price_satang: number | null;
  /** มีแพ็กเกจพรีออเดอร์ / สั่งทำ (ป้ายบนการ์ดสินค้า) */
  sale_badge: 'preorder' | 'made_to_order' | null;
}

export interface ProductDetail extends Product {
  category: { slug: string; name: string } | null;
  images: ProductImage[];
  variants: (ProductVariant & { available: number | null })[];
  addons: { id: string; name: string; price_satang: number }[];
}
