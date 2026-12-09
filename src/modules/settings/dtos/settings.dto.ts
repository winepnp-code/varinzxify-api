import { z } from 'zod';

import { HOME_SECTIONS } from '../../../database';

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'รูปแบบสีต้องเป็น #RRGGBB');
const url = z.url().nullable();
const monthDay = z
  .string()
  .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'รูปแบบ MM-DD');

/** ช่องทางติดต่อที่รองรับ (ไอคอนแบรนด์ฝั่งเว็บ) */
export const CONTACT_TYPES = [
  'line',
  'facebook',
  'messenger',
  'instagram',
  'tiktok',
  'discord',
  'telegram',
  'x',
  'youtube',
  'phone',
  'email',
  'website',
  'custom',
] as const;

/** เอฟเฟคเทศกาลที่หน้าเว็บวาดได้ */
export const EFFECTS = [
  'snow',
  'sakura',
  'hearts',
  'fireworks',
  'lanterns',
  'water',
  'krathong',
  'halloween',
  'confetti',
  'stars',
] as const;

/** ตำแหน่ง toast และระดับการเคลื่อนไหว (ใช้ใน setting key "ui") */
export const TOAST_POSITIONS = [
  'top',
  'bottom',
  'top-right',
  'bottom-right',
] as const;
export const MOTION_LEVELS = ['full', 'calm', 'off'] as const;

export const settingSchemas = {
  // หน้าตา & การเคลื่อนไหว: แอดมินเลือกที่ /admin/settings/ui → เว็บอ่านใน layout.tsx (UiProvider)
  // ทุกช่องมีค่าเริ่มต้น: เพิ่มช่องใหม่ในอนาคตได้ ข้อมูลเก่าไม่พัง
  ui: z.object({
    // ชื่อตัวโหลด เก็บเป็นข้อความ: เว็บเพิ่มแบบใหม่ได้โดยไม่ต้องแก้ API (ไม่รู้จัก → ใช้ค่าเริ่มต้น)
    loader: z
      .string()
      .regex(/^[a-z0-9-]{1,40}$/, 'ชื่อตัวโหลดไม่ถูกต้อง')
      .default('orbit'),
    toast_position: z.enum(TOAST_POSITIONS).default('top'),
    toast_duration: z.number().int().min(2000).max(10_000).default(4000),
    motion: z.enum(MOTION_LEVELS).default('full'),
    route_progress: z.boolean().default(true),
    overlay_blur: z.boolean().default(true),
  }),
  // ดันสินค้าค้างสต๊อก: แอดมินตั้งที่ /admin/settings/stock_push
  // → ฐานข้อมูลอ่านใน clearance_list() (migrations/20261213000100_clearance.sql) ใช้คิดราคา/แจ้งเตือน
  stock_push: z.object({
    enabled: z.boolean().default(true), // เปิดดันหน้าร้าน (ปิด = แจ้งเตือนหลังบ้านอย่างเดียว)
    min_units: z.number().int().min(1).max(10_000).default(5), // ค้างกี่ชิ้นขึ้นไปถึงนับ
    discount_percent: z.number().int().min(0).max(90).default(10), // ลดอัตโนมัติ (0 = ไม่ลด)
    title: z.string().trim().min(1).max(60).default('ของพร้อมส่ง จัดเต็ม'),
    subtitle: z.string().trim().max(120).default('พร้อมส่งทันที ราคาพิเศษช่วงนี้'),
    badge: z.string().trim().min(1).max(24).default('พร้อมส่งทันที'),
    max_items: z.number().int().min(4).max(24).default(8),
  }),
  store: z.object({
    name: z.string().min(1).max(60),
    tagline: z.string().max(120),
    logo_path: z.string().nullable(),
    favicon_path: z.string().nullable(),
  }),
  theme: z.object({
    preset: z.string().max(30).default('custom'),
    primary: hex,
    accent: hex.optional(),
    background: hex,
    mode: z.enum(['light', 'dark']),
    radius: z.number().min(0).max(2).default(1.25),
  }),
  contact: z.object({
    hours: z.string().max(80).nullable(),
    channels: z
      .array(
        z.object({
          type: z.enum(CONTACT_TYPES),
          label: z.string().trim().min(1).max(40),
          value: z.string().trim().min(1).max(300),
          icon: z.string().max(40).optional(),
          enabled: z.boolean().default(true),
        }),
      )
      .max(20)
      .default([]),
    floating: z.boolean().default(true),
    // ค่ารูปแบบเดิม (ยังอ่านได้)
    line_oa: z.string().max(40).nullish(),
    line_url: url.optional(),
    email: z.email().nullish(),
    facebook: url.optional(),
    instagram: url.optional(),
    tiktok: url.optional(),
  }),
  effects: z.object({
    enabled: z.boolean(),
    allow_customer: z.boolean(),
    schedule: z
      .array(
        z.object({
          effect: z.enum(EFFECTS),
          from: monthDay,
          to: monthDay,
          label: z.string().trim().min(1).max(40),
        }),
      )
      .max(30),
  }),
  payment_info: z.object({
    bank_name: z.string().max(60),
    account_name: z.string().max(80),
    account_no: z.string().max(30),
    promptpay_id: z.string().max(20).optional(),
    promptpay: z.boolean(),
    truemoney: z.boolean(),
    bank_transfer: z.boolean(),
  }),
  star_rules: z.object({
    satang_per_star: z.number().int().min(100),
    expire_days: z.number().int().min(1).max(3650),
    review_stars: z.number().int().min(0).max(100),
    referral_stars: z.number().int().min(0).max(1000),
    card_slots: z.number().int().min(1).max(30),
  }),
  features: z.object({
    reviews: z.boolean(),
    rewards: z.boolean(),
    membership: z.boolean(),
    referrals: z.boolean(),
    coupons: z.boolean(),
    flash_sale: z.boolean(),
    wallet: z.boolean().default(true),
    promotions: z.boolean().default(true),
    support: z.boolean().default(true),
    faq: z.boolean().default(true),
    order_lookup: z.boolean().default(true),
    favorites: z.boolean().default(true),
  }),
  maintenance: z.object({
    enabled: z.boolean(),
    message: z.string().trim().max(300).default(''),
    orders_paused: z.boolean().default(false),
    orders_message: z.string().trim().max(300).default(''),
  }),
  product_display: z.object({
    page_size: z.number().int().min(6).max(60),
    show_stock: z.boolean(),
    show_sold: z.boolean(),
    default_sort: z.enum([
      'popular',
      'newest',
      'price_asc',
      'price_desc',
      'rating',
    ]),
  }),
  legal: z.object({
    terms_md: z.string().max(50_000),
    privacy_md: z.string().max(50_000),
  }),
  home_text: z.object({
    hero_title: z.string().max(80),
    hero_subtitle: z.string().max(160),
  }),
  slip_verify: z.object({
    provider: z.enum(['slipok', 'rdcw', 'none']),
    auto_approve: z.boolean(),
    max_age_minutes: z.number().int().min(10).max(10_080),
  }),
  tax: z.object({
    vat_registered: z.boolean(),
    vat_rate: z.number().min(0).max(20),
    request_days: z.number().int().min(1).max(365),
    prefix: z.string().regex(/^[A-Z]{2,6}$/, 'ใช้ A–Z 2–6 ตัว'),
    seller_name: z.string().max(200),
    seller_tax_id: z.string().max(20),
    seller_branch: z.string().max(60),
    seller_address: z.string().max(500),
  }),
} as const;

export const sectionsUpdate = z
  .array(
    z.object({
      key: z.enum(HOME_SECTIONS),
      enabled: z.boolean(),
      sort: z.number().int().min(1).max(99),
    }),
  )
  .length(HOME_SECTIONS.length)
  .refine(
    (rows) => new Set(rows.map((r) => r.key)).size === rows.length,
    'มี Section ซ้ำ',
  );
