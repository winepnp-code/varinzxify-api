import { z } from 'zod';
import { PRODUCT_KINDS } from '../../channels/channel.registry';
import { deliveryTemplate } from '../../inventory/dtos/delivery-template';

const slug = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9-]+$/, 'slug ใช้ a-z 0-9 และ - เท่านั้น');

export const productListQuery = z.object({
  q: z.string().trim().max(60).optional(),
  category: slug.optional(),
  // กรองตามชนิดสินค้า → ใช้แยกช่องทางขาย (เติมเกม /games = game, ขายฟอนต์ /fonts = font)
  kind: z.enum(PRODUCT_KINDS).optional(),
  sort: z
    // manual = ลำดับที่แอดมินจัดเอง (ยังไม่เคยจัด = ตามยอดขาย)
    .enum(['manual', 'popular', 'newest', 'price_asc', 'price_desc', 'rating'])
    .default('popular'),
  featured: z.coerce.boolean().optional(),
  onSale: z.coerce.boolean().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(60).default(24),
});
export type ProductListQuery = z.infer<typeof productListQuery>;

export const variantInput = z
  .object({
    id: z.uuid().optional(),
    code: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[a-z0-9_]+$/),
    name: z.string().trim().min(1).max(80),
    account_type: z.string().trim().max(80).nullish(),
    duration_days: z.number().int().positive().nullish(),
    original_price_satang: z.number().int().positive().nullish(),
    sale_price_satang: z.number().int().positive(),
    cost_price_satang: z.number().int().nonnegative().nullish(),
    delivery_mode: z
      .enum(['inventory', 'manual', 'provider'])
      .default('inventory'),
    delivery_template: deliveryTemplate.nullish(),
    provider_sku: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9._-]{1,80}$/)
      .nullish(),
    provider_requires_server: z.boolean().optional(),
    stock_counter: z.number().int().nonnegative().nullish(),
    low_stock_threshold: z.number().int().nonnegative().default(3),
    devices: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
    warranty: z.string().trim().max(200).nullish(),
    warranty_days: z.number().int().nonnegative().nullish(),
    renewable: z.boolean().default(true),
    active: z.boolean().default(true),
    sort: z.number().int().default(0),
    sale_type: z
      .enum(['instant', 'preorder', 'made_to_order'])
      .default('instant'),
    lead_days_min: z.number().int().min(0).max(365).nullish(),
    lead_days_max: z.number().int().min(0).max(365).nullish(),
    // แอปพรีเมียม (สต๊อกรายจอ · modules/premium): ไม่ส่งมา = ไม่แตะค่าเดิม (ไม่มี default)
    form_template_id: z.uuid().nullish(),
    rule_set_ids: z.array(z.uuid()).max(20).optional(),
    expiry_mode: z.enum(['none', 'fixed', 'from_paid']).optional(),
    claim_days: z.number().int().min(0).max(365).nullish(),
    // แอปพรีเมียม ระยะ 3: ราคาตัวแทน + โควตาตัวแทน + ผูกผู้ให้บริการ (premium.provider.ts) — ไม่ส่งมา = ไม่แตะ
    reseller_price_satang: z.number().int().min(0).max(100_000_000).nullish(),
    reseller_quota: z.number().int().min(1).max(100_000).nullish(),
    reseller_quota_period: z.enum(['day', 'month']).optional(),
    provider_connector_id: z.uuid().nullish(),
  })
  .refine(
    // แอปพรีเมียม: ส่งจากสต๊อกรายจอ ขายแบบพร้อมส่งหรือพรีออเดอร์ (สั่งทำไม่ได้)
    (v) => !v.form_template_id || (v.delivery_mode === 'inventory' && v.sale_type !== 'made_to_order'),
    {
      message: 'ตัวเลือกที่ใช้แม่แบบสต๊อกรายจอ ต้องส่งอัตโนมัติจากสต๊อก และขายแบบพร้อมส่งหรือพรีออเดอร์',
      path: ['form_template_id'],
    },
  )
  .refine(
    (v) =>
      v.lead_days_min == null ||
      v.lead_days_max == null ||
      v.lead_days_max >= v.lead_days_min,
    { message: 'ระยะเวลาสูงสุดต้องไม่น้อยกว่าต่ำสุด', path: ['lead_days_max'] },
  )
  .refine(
    (v) =>
      !v.original_price_satang || v.original_price_satang > v.sale_price_satang,
    {
      message: 'ราคาปกติต้องมากกว่าราคาขาย',
      path: ['original_price_satang'],
    },
  );

export const productUpsert = z.object({
  category_id: z.uuid(),
  slug,
  name: z.string().trim().min(1).max(120),
  short_description: z.string().trim().max(160).nullish(),
  description: z.string().trim().max(10_000).nullish(),
  // ไอคอน/โลโก้แอป (ชื่อจากชุดไอคอนหน้าเว็บ components/ui/app-icon.tsx) · ว่าง = ใช้ไอคอนหมวด
  icon: z
    .union([z.literal('').transform(() => null), z.string().trim().regex(/^(brand:)?[a-z0-9-]{1,32}$/)])
    .nullish(),
  kind: z.enum(PRODUCT_KINDS).default('app'), // app/game/font → กำหนดว่าสินค้าไปโผล่ช่องทางขายไหน (channels/channel.registry.ts)
  requires_uid: z.boolean().default(false),
  status: z
    .enum(['draft', 'active', 'out_of_stock', 'archived'])
    .default('draft'),
  is_featured: z.boolean().default(false),
  api_enabled: z.boolean().default(false),
  sort: z.number().int().default(0),
  variants: z.array(variantInput).min(1).max(1000),
});
export type ProductUpsert = z.infer<typeof productUpsert>;

/** กลุ่มที่จัดลำดับ: หมวดหนึ่ง หรือสินค้าแนะนำหน้าแรก (category_id = null) */
export const productReorder = z.object({
  category_id: z.uuid().nullable(),
  ids: z.array(z.uuid()).min(1).max(500),
});
/** ยกเลิกลำดับที่จัดเองของกลุ่ม (ต้องส่ง category_id เสมอ กันลืมแล้วไปล้างสินค้าแนะนำ) */
export const productOrderReset = productReorder.pick({ category_id: true });
