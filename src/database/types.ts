/** ชนิดข้อมูลฝั่งแอป (ตรงกับ varinzxify-api/supabase/migrations) — ใช้แคสต์ผลลัพธ์จาก query */

// ชนิดสินค้า (enum public.product_kind) — เพิ่มชนิดใหม่ต้องแก้ modules/channels/channel.registry.ts ด้วย
export type ProductKind = 'app' | 'game' | 'font' | 'mobile' | 'card' | 'bill';
export type ProductStatus = 'draft' | 'active' | 'out_of_stock' | 'archived';
export type MembershipCode = 'regular' | 'vip_monthly' | 'vip_yearly';
export type OrderStatus =
  | 'pending'
  | 'paid'
  | 'processing'
  | 'delivered'
  | 'failed'
  | 'expired'
  | 'refunded';

import type { HomeSectionKey } from '../shared/validators/access';

export {
  HOME_SECTIONS,
  type HomeSectionKey,
} from '../shared/validators/access';

export interface SiteSection {
  key: HomeSectionKey;
  enabled: boolean;
  sort: number;
  settings: Record<string, unknown>;
}

export interface Category {
  image_path?: string | null;
  id: string;
  slug: string;
  name: string;
  kind: ProductKind;
  icon: string | null;
  sort: number;
  /** หมวดแม่ (null = หมวดหลัก) ลึกได้ 3 ชั้น ← migrations/20270106000000_category_tree.sql */
  parent_id?: string | null;
  /** สีวงกลมเครือฟอนต์ (pastel token) ← migrations/20270109000000_font_store.sql */
  color?: 'pink' | 'lavender' | 'mint' | 'peach' | 'sky' | null;
  /** หมวดแนะนำ (หน้าแรก) และลำดับในกลุ่มแนะนำ */
  featured?: boolean;
  featured_sort?: number;
  /** ส่วนลดหมวด 0–90% (ร้านค้าปกติเท่านั้น หมวดย่อยรับต่อจากหมวดแม่) */
  discount_percent?: number;
}

/** พร้อมส่ง / พรีออเดอร์ (สั่งได้แม้ของหมด รอคิว) / สั่งทำ (ไม่ใช้สต๊อก มีระยะเวลาทำ) */
export type SaleType = 'instant' | 'preorder' | 'made_to_order';

export interface ProductVariant {
  delivery_mode?: 'inventory' | 'manual' | 'provider';
  id: string;
  product_id: string;
  code: string;
  name: string;
  account_type: string | null;
  duration_days: number | null;
  original_price_satang: number | null;
  sale_price_satang: number;
  stock: number | null;
  devices: string[];
  warranty: string | null;
  active: boolean;
  sort: number;
  sale_type: SaleType;
  lead_days_min: number | null;
  lead_days_max: number | null;
}

export interface Product {
  id: string;
  category_id: string;
  slug: string;
  name: string;
  short_description: string | null;
  description: string | null;
  image_path: string | null;
  /** ไอคอน/โลโก้แอป เช่น brand:netflix (migration 20261225000000_product_icon) */
  icon: string | null;
  kind: ProductKind;
  requires_uid: boolean;
  status: ProductStatus;
  is_featured: boolean;
  rating_avg: number;
  rating_count: number;
  sold_count: number;
  sort: number;
  created_at: string;
}
