import type { ProductDetail } from '../../products/types/product.type';

/** ชื่อสี pastel ของธีม (วงกลมเครือ) ← categories.color */
export type FamilyColor = 'pink' | 'lavender' | 'mint' | 'peach' | 'sky';

/** ประเภทสิทธิ์ (ตาราง font_license_tiers, แอดมินตั้งที่ /admin/r/font_license_tiers) */
export interface FontLicenseTier {
  code: string;
  name: string;
  emoji: string | null;
  audience: string | null;
  usage: string | null;
  conditions: string | null;
  devices: number | null;
  rank: number;
  recommended: boolean;
}

/** เครือฟอนต์ = หมวด kind font */
export interface FontFamily {
  slug: string;
  name: string;
  icon: string | null;
  image_path: string | null;
  color: FamilyColor | null;
  count: number;
}

/** การ์ดฟอนต์หน้า /fonts */
export interface FontCard {
  id: string;
  slug: string;
  name: string;
  family: { slug: string; name: string; color: FamilyColor | null } | null;
  /** path ใน bucket สาธารณะ font-previews (null = ยังไม่มีไฟล์ตัวอย่าง → แสดงชื่อแทน) */
  preview_path: string | null;
  sample_text: string | null;
  tags: string[];
  is_bundle: boolean;
  bundle_count: number;
  from_price_satang: number | null;
  original_price_satang: number | null;
  sold_count: number;
  /** แอดมินติ๊ก "แนะนำ" / ปักหมุด "ขายดี" (เฉพาะหน้า /fonts) */
  featured: boolean;
  bestseller: boolean;
  rating_avg: number;
  rating_count: number;
  created_at: string;
}

/** โปรร้านฟอนต์: ซื้อครบ qty ฟอนต์ (สิทธิ์ tier_code) → ราคารวมพิเศษ หรือ ลด % ← ตาราง font_deals */
export interface FontDeal {
  id: string;
  title: string;
  description: string | null;
  qty: number;
  tier_code: string;
  tier_name: string;
  deal_price_satang: number | null;
  discount_percent: number | null;
  ends_at: string | null;
}

/**
 * แบนเนอร์โปรร้านฟอนต์ (สไลด์บนสุดหน้า /fonts) ← ตาราง font_banners
 * ราคาคิดจากแพ็กเกจจริงของสิทธิ์ที่เลือก · ราคาเต็มของชุด = ผลรวมราคาฟอนต์ในชุดสิทธิ์เดียวกัน
 */
export interface FontBanner {
  id: string;
  title: string;
  /** null = หน้าเว็บสร้างข้อความรองให้เอง */
  subtitle: string | null;
  /** path ใน bucket สาธารณะ product-images */
  image_path: string | null;
  badge: string | null;
  button_label: string | null;
  color: FamilyColor;
  ends_at: string | null;
  font: { slug: string; name: string; is_bundle: boolean; bundle_count: number };
  /** ไฟล์ตัวอย่างสำหรับแสดงหัวข้อด้วยฟอนต์จริง (ชุด = ฟอนต์ตัวแรกในชุด) */
  preview_path: string | null;
  tier_name: string | null;
  price_satang: number | null;
  /** ราคาเต็ม (null = ไม่มีส่วนลด) */
  original_satang: number | null;
  saving_satang: number;
}

export interface FontHome {
  families: FontFamily[];
  tags: string[];
  fonts: FontCard[];
  tiers: FontLicenseTier[];
  /** โปรที่เปิดอยู่ตอนนี้ */
  deals: FontDeal[];
  /** เวลาจบ Flash Sale ของร้าน (ตัวเดียวกับหน้าแรก) → นับถอยหลังหัวข้อ "ดีลพิเศษ" · ไม่มี = null */
  flash_sale_ends_at: string | null;
  /** แบนเนอร์โปร (สไลด์บนสุด) */
  banners: FontBanner[];
}

/** หน้าฟอนต์ /fonts/[slug] (ไม่มี path ไฟล์ขาย) */
export interface FontDetail {
  product: ProductDetail;
  family: FontCard['family'];
  /** ไฟล์ตัวอย่างน้ำหนักปกติ (การ์ด/ตารางอักษร/ทดลองพิมพ์) */
  preview_path: string | null;
  /** ไฟล์ตัวอย่างน้ำหนักบาง/หนา สำหรับปุ่มในกล่องทดลองพิมพ์ (แอดมินอัปเพิ่มได้) */
  preview_weights: { thin: string | null; bold: string | null };
  sample_text: string | null;
  file_format: string;
  compatible_apps: string;
  tags: string[];
  is_bundle: boolean;
  /** แพ็กเกจของสินค้านี้ที่ตรงกับประเภทสิทธิ์ (เรียงตาม rank) */
  licenses: { variant_id: string; tier: FontLicenseTier; sale_price_satang: number; original_price_satang: number | null }[];
  /** แพ็กเกจส่งอีเมลของฟอนต์แบบเดิม เมื่อไม่มีใบอนุญาตให้เลือก */
  email_variant_ids: string[];
  /** ฟอนต์ในชุด (หน้าชุดฟอนต์) */
  bundle_fonts: FontCard[];
  /** ชุดที่มีฟอนต์นี้ */
  in_bundles: FontCard[];
  /** ฟอนต์อื่นในเครือเดียวกัน */
  family_fonts: FontCard[];
  /** โปรที่ใช้กับฟอนต์นี้ได้ (ฟอนต์เดี่ยวที่มีแพ็กเกจสิทธิ์ตรงกับโปร) */
  deals: FontDeal[];
  /** เวลาจบ Flash Sale ของร้าน → นับถอยหลังหัวข้อ "ฟอนต์นี้ร่วมโปร" · ไม่มี = null */
  flash_sale_ends_at: string | null;
}

export type FontLicenseStatus = 'active' | 'upgraded' | 'revoked';

/** ใบอนุญาตในคลังฟอนต์ของลูกค้า */
export interface MyFontLicense {
  id: string;
  license_no: string;
  status: FontLicenseStatus;
  tier_code: string;
  tier: Omit<FontLicenseTier, 'code' | 'recommended'>;
  holder_name: string | null;
  holder_locked: boolean;
  issued_at: string;
  order_id: string;
  download_count: number;
  revoke_reason: string | null;
  font: { id: string; slug: string; name: string; preview_path: string | null; has_file: boolean };
  bundle: { slug: string; name: string } | null;
  verify_token: string;
  /** ใบนี้ถูกอัปเกรดแล้ว → เลขใบใหม่ */
  upgraded_to_no: string | null;
}

/** ตัวเลือกอัปเกรดสิทธิ์ของใบหนึ่ง (GET /fonts/licenses/:id/upgrades) · ราคาส่วนต่างคิดในฐานข้อมูล */
export interface FontUpgradeOption {
  variant_id: string;
  tier: FontLicenseTier;
  upgrade_satang: number;
}

/** ผลหน้าตรวจสอบสาธารณะ (ไม่มีอีเมล/คำสั่งซื้อ) */
export interface FontLicenseCheck {
  license_no: string;
  status: FontLicenseStatus;
  font_name: string;
  tier_name: string;
  holder_name: string;
  issued_at: string;
  revoked_at: string | null;
  upgraded_to: string | null;
}

/** ลิงก์โหลดไฟล์ฟอนต์ + ใบอนุญาต PDF พร้อมกัน (GET /fonts/licenses/:id/files) ← ปุ่มเดียวในคลังฟอนต์ */
export interface FontLicenseFiles {
  font: { url: string; filename: string };
  certificate: { url: string; filename: string };
  expires_in: number;
}

/** ราคาตามประเภทสิทธิ์ของฟอนต์หนึ่ง (หน้าแอดมินจัดการฟอนต์) · variant_id null = ยังไม่เคยขายสิทธิ์นี้ */
export interface AdminFontPrice {
  tier_code: string;
  variant_id: string | null;
  active: boolean;
  sale_price_satang: number | null;
  original_price_satang: number | null;
  /** ราคากลางของประเภทนี้ (ตั้งที่ ประเภทใบอนุญาตฟอนต์) · null = ยังไม่ตั้ง */
  default_price_satang: number | null;
  default_original_satang: number | null;
}

/** ขาดอะไรถึงยังขายไม่ได้ (หน้าสต๊อกฟอนต์บอกเป็นป้าย) */
export type AdminFontMissing = 'file' | 'price' | 'draft' | 'bundle_fonts' | 'preview';

/** แถวในหน้าสต๊อกฟอนต์ /admin/fonts (GET /admin/fonts) */
export interface AdminFontRow {
  id: string;
  slug: string;
  name: string;
  status: 'draft' | 'active' | 'out_of_stock' | 'archived';
  family: string | null;
  preview_path: string | null;
  sample_text: string | null;
  has_file: boolean;
  file_size: number | null;
  /** มีไฟล์ตัวอย่างน้ำหนักบาง / หนา */
  weights: { thin: boolean; bold: boolean };
  is_bundle: boolean;
  bundle_count: number;
  /** แพ็กเกจราคาที่เปิดขาย / ประเภทสิทธิ์ที่เปิดใช้ทั้งหมด */
  priced_tiers: number;
  total_tiers: number;
  from_price_satang: number | null;
  sold_count: number;
  licenses_issued: number;
  ready: boolean;
  missing: AdminFontMissing[];
}

export type AdminFontFilter = 'all' | 'ready' | 'not_ready' | 'bundle' | 'draft';

/** รายการสต๊อกฟอนต์ + ตัวเลขสรุปของแต่ละตัวกรอง */
export interface AdminFontList {
  items: AdminFontRow[];
  summary: Record<AdminFontFilter, number>;
  meta: { page: number; pageSize: number; total: number; totalPages: number };
}
