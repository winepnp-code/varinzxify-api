import type { Product, ProductVariant } from '../../../database';

export interface ProductImage {
  storage_path: string;
  alt: string | null;
  width: number | null;
  height: number | null;
}

/** หมวดของสินค้า (icon = ไอคอนหมวด ใช้แทนเมื่อสินค้าไม่มีรูป/ไอคอน) */
export type ProductCategoryRef = { slug: string; name: string; icon?: string | null } | null;

export interface ProductListItem extends Pick<
  Product,
  | 'id'
  | 'slug'
  | 'name'
  | 'short_description'
  | 'icon'
  | 'kind'
  | 'status'
  | 'rating_avg'
  | 'rating_count'
  | 'sold_count'
  | 'is_featured'
  | 'created_at'
> {
  category: ProductCategoryRef;
  image: ProductImage | null;
  /** ราคาเริ่มต้น (แพ็กเกจที่ถูกที่สุด) */
  from_price_satang: number | null;
  /** ราคาสูงสุดหลังส่วนลด และยอดรวมเฉพาะสินค้าที่ทราบจำนวนครบทุกแพ็กเกจ */
  to_price_satang?: number | null;
  stock_total?: number | null;
  original_price_satang: number | null;
  /** มีแพ็กเกจพรีออเดอร์ / สั่งทำ (ป้ายบนการ์ดสินค้า) */
  sale_badge: 'preorder' | 'made_to_order' | null;
  /** ข้อความป้ายของค้างสต๊อกที่ระบบดันขาย (แอดมินตั้งใน stock_push) / null = ไม่ใช่ */
  clearance_badge?: string | null;
}

export interface ProductDetail extends Product {
  category: ProductCategoryRef;
  images: ProductImage[];
  /** clearance = แพ็กเกจนี้ระบบดันขายอยู่ (ราคา sale_price ลดแล้ว ราคาเดิมอยู่ใน original_price) */
  variants: (ProductVariant & {
    available: number | null;
    clearance?: boolean;
    delivery_login_required?: boolean;
    provider_requires_server?: boolean;
    provider_available?: boolean;
  })[];
  /** ข้อความป้ายของค้างสต๊อก (แสดงเมื่อแพ็กเกจที่เลือกมี clearance) */
  clearance_badge?: string | null;
  addons: { id: string; name: string; price_satang: number }[];
}
