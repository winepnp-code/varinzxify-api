import { z } from 'zod';

import type { Permission } from '../../common/guards/actor.guard';
import { TAX_ITEM_CODES, TAX_ITEMS } from '../invoices/tax-items';

/**
 * ทรัพยากรหลังบ้านแบบ CRUD ทั่วไป — เพิ่มตารางใหม่ได้โดยเพิ่ม config ที่นี่ที่เดียว
 * (หน้า list/ฟอร์ม/ส่งออก CSV ฝั่งเว็บสร้างจาก fields ให้อัตโนมัติ)
 * ทุกการเขียนผ่าน Zod schema และตรวจสิทธิ์ที่ service — ไม่มีการส่งชื่อคอลัมน์จากหน้าเว็บตรงไปที่ฐานข้อมูล
 */
import type { ResourceField } from './fields';

export type { FieldType, ResourceField } from './fields';

export interface ResourceConfig {
  key: string;
  table: string;
  label: string;
  permission: Permission;
  fields: ResourceField[];
  schema: z.ZodType<Record<string, unknown>>;
  search: string[];
  order: { column: string; ascending: boolean };
  /** ล้างแคชหน้าร้านหลังแก้ไข */
  invalidate: string;
  /** ห้ามลบจริง: ใช้ปิดการใช้งานแทน */
  softDeleteColumn?: string;
  /** คอลัมน์ที่เก็บ path รูป: ลบไฟล์เก่าออกจาก storage เมื่อเปลี่ยนรูปหรือลบแถว */
  files?: string[];
  /** slug ว่าง = สร้างจากช่อง from ให้เอง (crud.service.ts save) · แก้แถวเดิมแล้วปล่อยว่าง = คง slug เดิม */
  autoSlug?: { from: string; prefix: string };
  /** งานต่อหลังบันทึก/สลับสวิตช์ (crud.service.ts) เช่น ราคากลางฟอนต์ → อัปเดตแพ็กเกจทุกฟอนต์ */
  afterSave?: () => Promise<unknown>;
  /** ล็อกแถวของตาราง เช่น เครือฟอนต์ = categories ที่ kind = 'font' เท่านั้น: ดู/แก้/ลบได้เฉพาะแถวนี้ · สร้างใหม่ใส่ค่าให้เอง (crud.service.ts) */
  scope?: { column: string; value: string };
}

const money = z.number().int().nonnegative();
/**
 * ช่องตัวเลขที่มีค่าเริ่มต้น: ฟอร์มกลาง (resource-form.tsx) ส่งช่องว่างมาเป็น null
 * zod .default() ใช้ได้เฉพาะ undefined → แปลง null เป็น undefined ก่อน ไม่งั้นบันทึกไม่ได้ ("ต้องกรอกทุกช่อง")
 */
const orDefault = <T extends z.ZodType>(schema: T, value: z.input<T>) =>
  z.preprocess((v) => (v === null || v === '' ? undefined : v), schema.default(value as never));
const optionalDate = z.iso
  .datetime({ offset: true })
  .nullish()
  .or(z.literal('').transform(() => null));
const textOrNull = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

export const RESOURCES: Record<string, ResourceConfig> = {
  categories: {
    key: 'categories',
    table: 'categories',
    label: 'หมวดหมู่',
    permission: 'products.manage',
    fields: [
      {
        name: 'name',
        label: 'ชื่อหมวด',
        type: 'text',
        required: true,
        list: true,
      },
      {
        name: 'slug',
        label: 'slug (URL)',
        type: 'text',
        list: true,
        help: 'ว่าง = สร้างจากชื่อให้เอง (a-z 0-9 และ -) · ตั้งแล้วอย่าเปลี่ยนภายหลัง เพราะลิงก์เดิมที่แชร์ไว้จะเปิดไม่เจอ',
      },
      {
        name: 'kind',
        label: 'ประเภท',
        type: 'select',
        options: [
          { value: 'app', label: 'แอป' },
          { value: 'game', label: 'เกม' },
          { value: 'font', label: 'ฟอนต์' },
          { value: 'mobile', label: 'เติมเงินมือถือ' },
          { value: 'card', label: 'บัตรเงินสด/บัตรเกม' },
        ],
        list: true,
      },
      {
        name: 'icon',
        label: 'ไอคอน',
        type: 'icon',
      },
      { name: 'image_path', label: 'ภาพหมวดหมู่', type: 'image',
        image: { kind:'library', width:800, height:450 },
        help: 'ภาพแนวนอน 800×450 พิกเซล วางจุดเด่นทางขวา ถ้าเว้นว่างจะใช้ไอคอน' },
      { name: 'sort', label: 'ลำดับ', type: 'number', list: true },
      {
        name: 'active',
        label: 'แสดงหน้าเว็บ',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
        help: 'ซ่อน = หมวดนี้ หมวดย่อย และสินค้าในหมวดไม่แสดงหน้าร้าน',
      },
      // หมวดแนะนำ (หน้าแรก) + ส่วนลดหมวด ← migrations/20270106000000_category_tree.sql
      // ย้ายหมวด/จัดลำดับทำที่หน้าต้นไม้ /admin/categories
      {
        name: 'featured',
        label: 'หมวดแนะนำ',
        type: 'boolean',
        list: true,
        toggle: ['แนะนำ', 'ปกติ'],
        help: 'แสดงในส่วน "หมวดแนะนำ" หน้าแรก',
      },
      {
        name: 'discount_percent',
        label: 'ส่วนลดหมวด (%)',
        type: 'number',
        help: '0–90 · ใช้กับสินค้าในหมวดนี้และหมวดย่อย (ไม่รวมเติมเกม wePAY และแอปพรีเมียม) ถ้ามีราคาล้างสต๊อกด้วย ใช้ราคาที่ถูกกว่า',
      },
      {
        // สีวงกลม "เครือ" บนหน้า /fonts (เฉพาะหมวดประเภทฟอนต์) ← modules/fonts
        name: 'color',
        label: 'สีวงกลมเครือฟอนต์',
        type: 'select',
        options: [
          { value: '', label: 'อัตโนมัติ' },
          { value: 'pink', label: 'ชมพู' },
          { value: 'mint', label: 'เขียวมิ้นต์' },
          { value: 'peach', label: 'ส้มพีช' },
          { value: 'lavender', label: 'ม่วงลาเวนเดอร์' },
          { value: 'sky', label: 'ฟ้า' },
        ],
        help: 'ใช้กับหมวดประเภทฟอนต์ (เครือ) เท่านั้น',
      },
      {
        // ชื่อรายการในใบกำกับภาษี: ใช้แนะนำตอนลูกค้าขอใบจากยอดเติมเงิน (modules/invoices/tax-items.ts)
        name: 'invoice_item',
        label: 'ชื่อรายการในใบกำกับภาษี',
        type: 'select',
        options: [
          { value: '', label: 'อัตโนมัติ (ตามประเภท)' },
          ...TAX_ITEMS.map((i) => ({
            value: i.code,
            label: `${i.th} · ${i.label}`,
          })),
        ],
        help: 'ว่าง = เกม → Online Game Top-up, แอป → Digital Subscription',
      },
    ],
    schema: z.object({
      name: z.string().trim().min(1).max(60),
      invoice_item: z
        .enum(TAX_ITEM_CODES)
        .nullish()
        .or(z.literal('').transform(() => null)),
      // ว่าง = สร้างจากชื่อ (autoSlug ด้านล่าง)
      slug: z
        .union([z.literal('').transform(() => null), z.string().trim().regex(/^[a-z0-9-]{2,60}$/, 'slug ใช้ a-z 0-9 และ - (2–60 ตัว)')])
        .nullish(),
      kind: z.enum(['app', 'game', 'font', 'mobile', 'card', 'bill']), // ตรงกับ PRODUCT_KINDS (channels/channel.registry.ts)
      icon: textOrNull(40),
      image_path: z.string().regex(/^library\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|png|jpg|avif)$/).nullish().or(z.literal('').transform(()=>null)),
      sort: orDefault(z.number().int(), 0),
      active: z.boolean().default(true),
      featured: z.boolean().default(false),
      discount_percent: orDefault(z.number().int().min(0).max(90), 0),
      color: z
        .enum(['pink', 'lavender', 'mint', 'peach', 'sky'])
        .nullish()
        .or(z.literal('').transform(() => null)),
    }),
    search: ['name', 'slug'],
    order: { column: 'sort', ascending: true },
    invalidate: 'catalog:v1:*',
    softDeleteColumn: 'active',
    autoSlug: { from: 'name', prefix: 'cat' },
  },
  // เครือฟอนต์ (ค่าย/แบรนด์ของฟอนต์) = หมวดหมู่ชนิดฟอนต์ ใช้ตาราง categories เดิม ← หน้า /fonts กรองตามเครือ (fonts/font.service.ts)
  // ฟอร์มเฉพาะช่องที่ใช้กับฟอนต์ ไม่มีส่วนลด/ใบกำกับ/ชนิดหมวดให้สับสน
  font_families: {
    key: 'font_families',
    table: 'categories',
    label: 'เครือฟอนต์',
    permission: 'products.manage',
    scope: { column: 'kind', value: 'font' },
    fields: [
      { name: 'name', label: 'ชื่อเครือ', type: 'text', required: true, list: true, help: 'เช่น VZM · แสดงเป็นตัวกรองบนหน้าร้านฟอนต์' },
      {
        name: 'slug',
        label: 'slug (URL)',
        type: 'text',
        list: true,
        help: 'ว่าง = สร้างจากชื่อให้เอง · ตั้งแล้วอย่าเปลี่ยนภายหลัง เพราะลิงก์ตัวกรองเครือที่แชร์ไว้จะเปิดไม่เจอ',
      },
      { name: 'image_path', label: 'โลโก้ / ภาพเครือ', type: 'image', image: { kind: 'library', width: 800, height: 450 }, help: 'ไม่ใส่ก็ได้ จะใช้วงกลมสีแทน' },
      {
        name: 'color',
        label: 'สีวงกลมเครือ',
        type: 'select',
        list: true,
        options: [
          { value: '', label: 'อัตโนมัติ' },
          { value: 'pink', label: 'ชมพู' },
          { value: 'mint', label: 'เขียวมิ้นต์' },
          { value: 'peach', label: 'ส้มพีช' },
          { value: 'lavender', label: 'ม่วงลาเวนเดอร์' },
          { value: 'sky', label: 'ฟ้า' },
        ],
      },
      { name: 'sort', label: 'ลำดับ', type: 'number', list: true },
      { name: 'active', label: 'แสดงหน้าร้าน', type: 'boolean', list: true, toggle: ['แสดง', 'ซ่อน'], help: 'ซ่อน = ฟอนต์ในเครือนี้ไม่แสดงหน้าร้าน' },
    ],
    schema: z.object({
      name: z.string().trim().min(1).max(60),
      slug: z
        .union([z.literal('').transform(() => null), z.string().trim().regex(/^[a-z0-9-]{2,60}$/, 'slug ใช้ a-z 0-9 และ - (2–60 ตัว)')])
        .nullish(),
      image_path: z.string().regex(/^library\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|png|jpg|avif)$/).nullish().or(z.literal('').transform(() => null)),
      color: z.enum(['pink', 'lavender', 'mint', 'peach', 'sky']).nullish().or(z.literal('').transform(() => null)),
      sort: orDefault(z.number().int(), 0),
      active: z.boolean().default(true),
    }),
    search: ['name', 'slug'],
    order: { column: 'sort', ascending: true },
    invalidate: 'catalog:v1:*',
    softDeleteColumn: 'active',
    autoSlug: { from: 'name', prefix: 'family' },
  },
  banners: {
    key: 'banners',
    table: 'banners',
    label: 'แบนเนอร์',
    permission: 'content.manage',
    fields: [
      {
        name: 'title',
        label: 'หัวข้อ',
        type: 'text',
        required: true,
        list: true,
      },
      { name: 'subtitle', label: 'ข้อความรอง', type: 'text' },
      {
        name: 'placement',
        label: 'ตำแหน่ง',
        type: 'select',
        options: [
          { value: 'hero', label: 'Hero Banner' },
          { value: 'promo', label: 'Promotional Banner' },
        ],
        list: true,
      },
      {
        name: 'image_path',
        label: 'รูปแบนเนอร์',
        type: 'image',
        image: { kind: 'banner', width: 1600, height: 600 },
        help: 'แนะนำ 1600×600px (8:3) · ระบบย่อและแปลงเป็น WebP ให้อัตโนมัติ',
      },
      { name: 'link', label: 'ลิงก์', type: 'text' },
      { name: 'sort', label: 'ลำดับ', type: 'number', list: true },
      { name: 'starts_at', label: 'เริ่มแสดง', type: 'datetime' },
      { name: 'ends_at', label: 'สิ้นสุด', type: 'datetime' },
      {
        name: 'active',
        label: 'แสดงหน้าเว็บ',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
      },
    ],
    schema: z.object({
      title: z.string().trim().min(1).max(120),
      subtitle: textOrNull(200),
      placement: z.enum(['hero', 'promo']),
      image_path: textOrNull(300),
      link: textOrNull(300).refine(
        (v) => !v || v.startsWith('/') || v.startsWith('https://'),
        'ลิงก์ต้องขึ้นต้นด้วย / หรือ https://',
      ),
      sort: orDefault(z.number().int(), 0),
      starts_at: optionalDate,
      ends_at: optionalDate,
      active: z.boolean().default(true),
    }),
    search: ['title'],
    order: { column: 'sort', ascending: true },
    invalidate: 'cms:v1:*',
    files: ['image_path'],
  },
  announcements: {
    key: 'announcements',
    table: 'announcements',
    label: 'ประกาศร้าน',
    permission: 'content.manage',
    fields: [
      {
        name: 'message',
        label: 'ข้อความ',
        type: 'text',
        required: true,
        list: true,
      },
      { name: 'link', label: 'ลิงก์', type: 'text' },
      { name: 'starts_at', label: 'เริ่ม', type: 'datetime', list: true },
      { name: 'ends_at', label: 'สิ้นสุด', type: 'datetime', list: true },
      {
        name: 'active',
        label: 'แสดงหน้าเว็บ',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
      },
    ],
    schema: z.object({
      message: z.string().trim().min(1).max(200),
      link: textOrNull(300),
      starts_at: optionalDate,
      ends_at: optionalDate,
      active: z.boolean().default(true),
    }),
    search: ['message'],
    order: { column: 'starts_at', ascending: false },
    invalidate: 'cms:v1:*',
  },
  site_updates: {
    key: 'site_updates',
    table: 'site_updates',
    label: 'ประกาศและอัปเดตเว็บ',
    permission: 'content.manage',
    fields: [
      {
        name: 'kind',
        label: 'ประเภท',
        type: 'select',
        options: [
          { value: 'important', label: 'ประกาศสำคัญ' },
          { value: 'update', label: 'อัปเดตเว็บ' },
          { value: 'restock', label: 'เติมสต็อก (ระบบสร้างอัตโนมัติ)' },
        ],
        list: true,
      },
      {
        name: 'audience',
        label: 'ผู้ที่เห็น',
        type: 'select',
        options: [
          { value: 'all', label: 'ทุกคนรวมผู้เยี่ยมชม' },
          { value: 'members', label: 'สมาชิกที่เข้าสู่ระบบ' },
        ],
        list: true,
      },
      {
        name: 'title',
        label: 'หัวข้อ',
        type: 'text',
        required: true,
        list: true,
      },
      { name: 'body', label: 'รายละเอียด', type: 'textarea' },
      { name: 'link', label: 'ลิงก์', type: 'text' },
      { name: 'starts_at', label: 'เริ่มแสดง', type: 'datetime', list: true },
      { name: 'ends_at', label: 'สิ้นสุด', type: 'datetime', list: true },
      {
        name: 'active',
        label: 'แสดงบนกระดิ่ง',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
      },
    ],
    schema: z.object({
      kind: z.enum(['restock', 'important', 'update']),
      audience: orDefault(z.enum(['all', 'members']), 'all'),
      title: z.string().trim().min(1).max(120),
      body: orDefault(z.string().trim().max(500), ''),
      link: textOrNull(300).refine(
        (v) =>
          !v ||
          (v.startsWith('/') && !v.startsWith('//')) ||
          v.startsWith('https://'),
        'ลิงก์ต้องเป็นหน้าเว็บในร้านหรือ https://',
      ),
      starts_at: optionalDate,
      ends_at: optionalDate,
      active: z.boolean().default(true),
    }),
    search: ['title', 'body'],
    order: { column: 'created_at', ascending: false },
    invalidate: 'cms:v1:*',
    softDeleteColumn: 'active',
  },
  faqs: {
    key: 'faqs',
    table: 'faqs',
    label: 'คำถามที่พบบ่อย',
    permission: 'content.manage',
    fields: [
      {
        name: 'question',
        label: 'คำถาม',
        type: 'text',
        required: true,
        list: true,
      },
      { name: 'answer', label: 'คำตอบ', type: 'textarea', required: true },
      { name: 'sort', label: 'ลำดับ', type: 'number', list: true },
      {
        name: 'active',
        label: 'แสดงหน้าเว็บ',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
      },
    ],
    schema: z.object({
      question: z.string().trim().min(1).max(200),
      answer: z.string().trim().min(1).max(3000),
      sort: orDefault(z.number().int(), 0),
      active: z.boolean().default(true),
    }),
    search: ['question', 'answer'],
    order: { column: 'sort', ascending: true },
    invalidate: 'cms:v1:*',
  },
  coupons: {
    key: 'coupons',
    table: 'coupons',
    label: 'คูปองส่วนลด',
    permission: 'coupons.manage',
    fields: [
      {
        name: 'code',
        label: 'โค้ด',
        type: 'text',
        required: true,
        list: true,
        help: 'คูปองไม่ลดสินค้า wePAY (เติมเกม เติมเงินมือถือ บัตร จ่ายบิล)',
      },
      { name: 'description', label: 'คำอธิบาย', type: 'text' },
      {
        name: 'discount_percent',
        label: 'ลด %',
        type: 'number',
        list: true,
        help: 'กรอกอย่างใดอย่างหนึ่ง: % หรือ บาท',
      },
      { name: 'discount_satang', label: 'ลด (บาท)', type: 'money', list: true },
      { name: 'max_discount_satang', label: 'ลดสูงสุด (บาท)', type: 'money' },
      { name: 'min_spend_satang', label: 'ยอดขั้นต่ำ (บาท)', type: 'money' },
      { name: 'max_uses', label: 'ใช้ได้ทั้งหมด (ครั้ง)', type: 'number' },
      { name: 'max_uses_per_user', label: 'ต่อคน (ครั้ง)', type: 'number' },
      {
        name: 'used_count',
        label: 'ใช้ไปแล้ว',
        type: 'number',
        list: true,
        help: 'ระบบนับให้อัตโนมัติ (แก้ไขไม่ได้)',
      },
      { name: 'vip_only', label: 'เฉพาะ VIP', type: 'boolean' },
      { name: 'starts_at', label: 'เริ่ม', type: 'datetime' },
      { name: 'expires_at', label: 'หมดอายุ', type: 'datetime', list: true },
      {
        name: 'active',
        label: 'แสดงหน้าเว็บ',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
      },
    ],
    schema: z
      .object({
        code: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z0-9_-]{3,40}$/),
        description: textOrNull(200),
        discount_percent: z.number().int().min(1).max(90).nullish(),
        discount_satang: money.positive().nullish(),
        max_discount_satang: money.nullish(),
        min_spend_satang: orDefault(money, 0),
        max_uses: z.number().int().positive().nullish(),
        max_uses_per_user: orDefault(z.number().int().positive(), 1),
        vip_only: z.boolean().default(false),
        starts_at: optionalDate,
        expires_at: optionalDate,
        active: z.boolean().default(true),
      })
      .refine(
        (v) => Boolean(v.discount_percent) !== Boolean(v.discount_satang),
        {
          message: 'กรอกส่วนลด % หรือ บาท อย่างใดอย่างหนึ่ง',
          path: ['discount_percent'],
        },
      ) as unknown as z.ZodType<Record<string, unknown>>,
    search: ['code', 'description'],
    order: { column: 'code', ascending: true },
    invalidate: 'cms:v1:*',
    softDeleteColumn: 'active',
  },
  promotions: {
    key: 'promotions',
    table: 'promotions',
    label: 'โปรโมชั่น',
    permission: 'promotions.manage',
    fields: [
      {
        name: 'title',
        label: 'ชื่อโปร',
        type: 'text',
        required: true,
        list: true,
      },
      { name: 'slug', label: 'slug', type: 'text', required: true },
      {
        name: 'kind',
        label: 'ประเภท',
        type: 'select',
        options: [
          { value: 'general', label: 'ทั่วไป' },
          { value: 'flash_sale', label: 'Flash Sale' },
          { value: 'bundle', label: 'Bundle' },
        ],
        list: true,
      },
      { name: 'description', label: 'รายละเอียด', type: 'textarea' },
      { name: 'discount_percent', label: 'ลด %', type: 'number', list: true },
      {
        name: 'bundle_price_satang',
        label: 'ราคา Bundle (บาท)',
        type: 'money',
      },
      { name: 'starts_at', label: 'เริ่ม', type: 'datetime', list: true },
      { name: 'ends_at', label: 'สิ้นสุด', type: 'datetime', list: true },
      {
        name: 'active',
        label: 'แสดงหน้าเว็บ',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
      },
    ],
    schema: z.object({
      title: z.string().trim().min(1).max(120),
      slug: z.string().regex(/^[a-z0-9-]{2,60}$/),
      kind: z.enum(['general', 'flash_sale', 'bundle']),
      description: textOrNull(2000),
      discount_percent: z.number().int().min(1).max(90).nullish(),
      bundle_price_satang: money.positive().nullish(),
      starts_at: optionalDate,
      ends_at: optionalDate,
      active: z.boolean().default(true),
    }),
    search: ['title', 'slug'],
    order: { column: 'starts_at', ascending: false },
    invalidate: 'catalog:v1:*',
  },
  rewards: {
    key: 'rewards',
    table: 'rewards',
    label: 'ของรางวัล',
    permission: 'rewards.manage',
    fields: [
      {
        name: 'name',
        label: 'ชื่อรางวัล',
        type: 'text',
        required: true,
        list: true,
      },
      { name: 'description', label: 'รายละเอียด', type: 'textarea' },
      {
        name: 'stars_cost',
        label: 'ใช้ดาว',
        type: 'number',
        required: true,
        list: true,
      },
      {
        name: 'reward_type',
        label: 'ประเภท',
        type: 'select',
        options: [
          { value: 'coupon', label: 'คูปอง' },
          { value: 'discount', label: 'ส่วนลด' },
          { value: 'free_package', label: 'แพ็กเกจฟรี' },
          { value: 'gift', label: 'ของรางวัล' },
        ],
        list: true,
      },
      {
        name: 'stock',
        label: 'จำนวน (ว่าง = ไม่จำกัด)',
        type: 'number',
        list: true,
      },
      {
        name: 'active',
        label: 'แสดงหน้าเว็บ',
        type: 'boolean',
        list: true,
        toggle: ['แสดง', 'ซ่อน'],
      },
    ],
    schema: z.object({
      name: z.string().trim().min(1).max(120),
      description: textOrNull(500),
      stars_cost: z.number().int().positive(),
      reward_type: z.enum(['coupon', 'discount', 'free_package', 'gift']),
      stock: z.number().int().nonnegative().nullish(),
      active: z.boolean().default(true),
    }),
    search: ['name'],
    order: { column: 'stars_cost', ascending: true },
    invalidate: 'cms:v1:*',
    softDeleteColumn: 'active',
  },
  // คลังกฎและวิธีใช้งาน (แอปพรีเมียม) — เลือกหลายชุดต่อแพ็กเกจที่ /admin/premium/variants/[id]
  // แก้ข้อความ → version +1 อัตโนมัติ · ออเดอร์เก่าเก็บสำเนาตอนซื้อไว้แล้ว (modules/premium)
  rule_sets: {
    key: 'rule_sets',
    table: 'rule_sets',
    label: 'คลังกฎและวิธีใช้งาน',
    permission: 'products.manage',
    fields: [
      {
        name: 'title',
        label: 'ชื่อชุดกฎ',
        type: 'text',
        required: true,
        list: true,
      },
      {
        name: 'body',
        label: 'ข้อความ',
        type: 'textarea',
        required: true,
        help: 'เช่น วิธีเข้าสู่ระบบ วิธีใช้ลิงก์เชิญ เงื่อนไขหมดอายุ ขั้นตอนเคลม',
      },
      {
        name: 'phase',
        label: 'แสดงเมื่อ',
        type: 'select',
        required: true,
        list: true,
        options: [
          { value: 'before', label: 'ก่อนซื้อ' },
          { value: 'after', label: 'หลังซื้อ' },
          { value: 'both', label: 'ทั้งสองช่วง' },
        ],
      },
      { name: 'sort', label: 'ลำดับ', type: 'number', list: true },
      {
        name: 'version',
        label: 'ฉบับที่',
        type: 'number',
        list: true,
        help: 'เพิ่มเองเมื่อแก้ข้อความ',
      },
      {
        name: 'active',
        label: 'ใช้งาน',
        type: 'boolean',
        list: true,
        toggle: ['ใช้', 'ปิด'],
      },
    ],
    schema: z.object({
      title: z.string().trim().min(1).max(120),
      body: z.string().trim().min(1).max(5000),
      phase: orDefault(z.enum(['before', 'after', 'both']), 'after'),
      sort: orDefault(z.number().int(), 0),
      active: z.boolean().default(true),
    }),
    search: ['title', 'body'],
    order: { column: 'sort', ascending: true },
    invalidate: 'cms:v1:*',
  },
  membership_plans: {
    key: 'membership_plans',
    table: 'membership_plans',
    label: 'แพ็กเกจสมาชิก VIP',
    permission: 'memberships.manage',
    fields: [
      {
        name: 'name',
        label: 'ชื่อแพ็กเกจ',
        type: 'text',
        required: true,
        list: true,
      },
      { name: 'code', label: 'รหัส', type: 'text', required: true, list: true },
      { name: 'price_satang', label: 'ราคา (บาท)', type: 'money', list: true },
      {
        name: 'duration_days',
        label: 'ระยะเวลา (วัน)',
        type: 'number',
        list: true,
      },
      {
        name: 'discount_percent',
        label: 'ส่วนลด % (แอปพรีเมียมและฟอนต์)',
        type: 'number',
        list: true,
      },
      { name: 'star_multiplier', label: 'ตัวคูณดาว', type: 'number' },
      { name: 'perks', label: 'สิทธิพิเศษ (คั่นด้วยบรรทัดใหม่)', type: 'tags' },
      { name: 'sort', label: 'ลำดับ', type: 'number' },
      {
        name: 'active',
        label: 'เปิดขาย',
        type: 'boolean',
        list: true,
        toggle: ['เปิดขาย', 'ซ่อน'],
      },
    ],
    schema: z.object({
      name: z.string().trim().min(1).max(60),
      code: z.string().regex(/^[a-z0-9_]{2,40}$/),
      price_satang: money,
      duration_days: z.number().int().positive().nullish(),
      discount_percent: z.number().int().min(0).max(90),
      star_multiplier: orDefault(z.number().positive().max(10), 1),
      perks: z.array(z.string().trim().min(1).max(100)).max(10).default([]),
      sort: orDefault(z.number().int(), 0),
      active: z.boolean().default(true),
    }),
    search: ['name', 'code'],
    order: { column: 'sort', ascending: true },
    invalidate: 'cms:v1:*',
    softDeleteColumn: 'active',
  },
  // ประเภทใบอนุญาตฟอนต์ (ตั้งกลางครั้งเดียว) → modules/fonts/README.md
  // แพ็กเกจของสินค้าฟอนต์ที่ "รหัสตัวเลือก" ตรงกับ code ตรงนี้ = ขายเป็นใบอนุญาตประเภทนั้น
  font_license_tiers: {
    key: 'font_license_tiers',
    table: 'font_license_tiers',
    label: 'ประเภทใบอนุญาตฟอนต์',
    permission: 'products.manage',
    fields: [
      { name: 'name', label: 'ชื่อสิทธิ์', type: 'text', required: true, list: true, help: 'เช่น Commercial Use ใช้เชิงพาณิชย์ (บุคคลทั่วไป)' },
      {
        name: 'code',
        label: 'รหัส',
        type: 'text',
        required: true,
        list: true,
        help: 'a-z 0-9 _ · ใช้เป็น "รหัสตัวเลือก" ของแพ็กเกจฟอนต์ · เปลี่ยนแล้วแพ็กเกจเดิมจะไม่ผูกกับสิทธิ์นี้',
      },
      { name: 'emoji', label: 'อีโมจิ', type: 'text' },
      { name: 'audience', label: 'เหมาะกับ', type: 'text', help: 'เช่น พ่อค้าแม่ค้า / ครีเอเตอร์ / นายหน้า' },
      { name: 'usage', label: 'การใช้งาน', type: 'textarea' },
      { name: 'conditions', label: 'เงื่อนไข', type: 'textarea', help: 'ข้อห้าม/จำนวนคน · แสดงบนหน้าฟอนต์และในใบรับรอง PDF' },
      {
        name: 'default_price_satang',
        label: 'ราคากลาง (บาท)',
        type: 'money',
        list: true,
        help: 'ตั้งครั้งเดียว ทุกฟอนต์ใช้ราคานี้ · แก้แล้วฟอนต์ทั้งหมดเปลี่ยนตามทันที (ยกเว้นฟอนต์ที่ติ๊ก "ตั้งราคาเอง") · ว่าง = ยังไม่ขายประเภทนี้',
      },
      { name: 'default_original_satang', label: 'ราคาเต็มกลาง (บาท)', type: 'money', help: 'ไม่บังคับ · ต้องมากกว่าราคากลาง จึงแสดงเป็นราคาขีดฆ่า' },
      { name: 'devices', label: 'จำนวนเครื่องที่ติดตั้งได้', type: 'number', help: 'ว่าง = ไม่ระบุ' },
      { name: 'rank', label: 'ระดับสิทธิ์', type: 'number', list: true, help: 'มาก = สิทธิ์กว้างกว่า (ใช้ตอนอัปเกรดสิทธิ์: อัปได้เฉพาะไประดับที่สูงกว่า)' },
      { name: 'recommended', label: 'ป้าย "แนะนำ"', type: 'boolean', list: true, toggle: ['แนะนำ', 'ปกติ'] },
      { name: 'sort', label: 'ลำดับ', type: 'number', list: true },
      { name: 'active', label: 'เปิดขาย', type: 'boolean', list: true, toggle: ['เปิด', 'ปิด'] },
    ],
    schema: z.object({
      name: z.string().trim().min(1).max(80),
      code: z.string().regex(/^[a-z0-9_]{2,30}$/, 'ใช้ a-z 0-9 _ 2–30 ตัว'),
      emoji: textOrNull(8),
      audience: textOrNull(200),
      usage: textOrNull(500),
      conditions: textOrNull(500),
      devices: z.number().int().min(1).max(999).nullish().transform((v) => v ?? null),
      default_price_satang: money.positive().max(100_000_000).nullish().transform((v) => v ?? null),
      default_original_satang: money.positive().max(100_000_000).nullish().transform((v) => v ?? null),
      rank: orDefault(z.number().int(), 0),
      recommended: z.boolean().default(false),
      sort: orDefault(z.number().int(), 0),
      active: z.boolean().default(true),
    }),
    search: ['name', 'code'],
    order: { column: 'sort', ascending: true },
    invalidate: 'catalog:v1:*',
    softDeleteColumn: 'active',
    // ราคากลางเปลี่ยน / เปิดประเภทใหม่ → อัปเดตแพ็กเกจของทุกฟอนต์ที่ใช้ราคากลาง ← fonts/font.prices.ts
    afterSave: async () => (await import('../fonts/font.prices')).syncTierPrices(),
  },
  // โปรร้านฟอนต์ (เฉพาะหน้า /fonts): จับคู่ / ซื้อครบ N ฟอนต์ ราคาพิเศษ ← migration 20270112000000_font_deals.sql
  font_deals: {
    key: 'font_deals',
    table: 'font_deals',
    label: 'โปรร้านฟอนต์ (จับคู่ / ซื้อครบ N ฟอนต์)',
    permission: 'products.manage',
    fields: [
      { name: 'title', label: 'ชื่อโปร', type: 'text', required: true, list: true, help: 'เช่น จับคู่ 2 ฟอนต์ 199.- / ซื้อ 3 ฟอนต์ ลด 20%' },
      { name: 'description', label: 'รายละเอียด', type: 'textarea' },
      { name: 'qty', label: 'ซื้อครบ (ฟอนต์)', type: 'number', required: true, list: true, help: '2 = จับคู่ · 3, 4 … ได้ถึง 10 (นับฟอนต์คนละตัว)' },
      {
        name: 'tier_code',
        label: 'ประเภทสิทธิ์',
        type: 'text',
        required: true,
        list: true,
        help: 'รหัสประเภทสิทธิ์ เช่น personal / commercial (ดูที่ ประเภทใบอนุญาตฟอนต์) · ฟอนต์ในตะกร้าต้องเป็นสิทธิ์นี้',
      },
      { name: 'deal_price_satang', label: 'ราคารวมพิเศษ (บาท)', type: 'money', list: true, help: 'กรอกอย่างใดอย่างหนึ่ง: ราคารวม หรือ ลด %' },
      { name: 'discount_percent', label: 'หรือ ลด %', type: 'number', list: true },
      { name: 'starts_at', label: 'เริ่ม', type: 'datetime', list: true },
      { name: 'ends_at', label: 'สิ้นสุด', type: 'datetime', list: true },
      { name: 'sort', label: 'ลำดับ', type: 'number' },
      { name: 'active', label: 'เปิดใช้', type: 'boolean', list: true, toggle: ['เปิด', 'ปิด'] },
    ],
    schema: z
      .object({
        title: z.string().trim().min(1).max(80),
        description: textOrNull(300),
        qty: z.number().int().min(2).max(10),
        tier_code: z.string().regex(/^[a-z0-9_]{2,30}$/, 'ใช้รหัสประเภทสิทธิ์ เช่น commercial'),
        deal_price_satang: money.positive().nullish().transform((v) => v ?? null),
        discount_percent: z.number().int().min(1).max(90).nullish().transform((v) => v ?? null),
        starts_at: optionalDate,
        ends_at: optionalDate,
        sort: orDefault(z.number().int(), 0),
        active: z.boolean().default(true),
      })
      .refine((v) => (v.deal_price_satang == null) !== (v.discount_percent == null), {
        message: 'กรอกอย่างใดอย่างหนึ่ง: ราคารวมพิเศษ หรือ ลด %',
        path: ['deal_price_satang'],
      }) as unknown as z.ZodType<Record<string, unknown>>,
    search: ['title', 'tier_code'],
    order: { column: 'sort', ascending: true },
    invalidate: 'catalog:v1:*',
    softDeleteColumn: 'active',
  },
  // แบนเนอร์โปรร้านฟอนต์ (สไลด์บนสุดของหน้า /fonts เท่านั้น) ← migration 20270113000000_font_banners.sql
  // ราคา/ประหยัด คำนวณที่ fonts/font.service.ts (bannersFor) จากแพ็กเกจจริง ไม่ต้องกรอกเอง
  font_banners: {
    key: 'font_banners',
    table: 'font_banners',
    label: 'แบนเนอร์โปรร้านฟอนต์',
    permission: 'content.manage',
    fields: [
      { name: 'title', label: 'หัวข้อ', type: 'text', required: true, list: true, help: 'เช่น เซต 7 วัน 699.- (แสดงด้วยฟอนต์ที่โปรโมต)' },
      {
        name: 'product_slug',
        label: 'ฟอนต์ / ชุดฟอนต์ (slug)',
        type: 'text',
        required: true,
        list: true,
        help: 'slug ของสินค้าฟอนต์ เช่น set-7-days (ดูได้จากลิงก์ /fonts/<slug>)',
      },
      {
        name: 'tier_code',
        label: 'ราคาของประเภทสิทธิ์',
        type: 'text',
        list: true,
        help: 'รหัสสิทธิ์ เช่น commercial · ว่าง = สิทธิ์ที่ร้านแนะนำ',
      },
      { name: 'subtitle', label: 'ข้อความรอง', type: 'text', help: 'ว่าง = สร้างให้อัตโนมัติ (จำนวนฟอนต์ · สิทธิ์ · วันหมดโปร)' },
      {
        name: 'image_path',
        label: 'รูปประกอบ',
        type: 'image',
        image: { kind: 'banner', width: 1200, height: 900 },
        help: 'แนะนำ 1200×900px (4:3) · ระบบย่อและแปลงเป็น WebP ให้อัตโนมัติ',
      },
      { name: 'badge', label: 'ป้ายมุม', type: 'text', help: 'ว่าง = "ประหยัด X.-" อัตโนมัติ' },
      { name: 'button_label', label: 'ข้อความปุ่ม', type: 'text', help: 'ว่าง = ดูฟอนต์ในชุด / ดูฟอนต์' },
      {
        name: 'color',
        label: 'สีการ์ด',
        type: 'select',
        options: [
          { value: 'peach', label: 'พีช' },
          { value: 'pink', label: 'ชมพู' },
          { value: 'lavender', label: 'ม่วงลาเวนเดอร์' },
          { value: 'mint', label: 'มิ้นต์' },
          { value: 'sky', label: 'ฟ้า' },
        ],
      },
      { name: 'starts_at', label: 'เริ่มแสดง', type: 'datetime' },
      { name: 'ends_at', label: 'สิ้นสุด', type: 'datetime', list: true },
      { name: 'sort', label: 'ลำดับ', type: 'number', list: true },
      { name: 'active', label: 'แสดงหน้าเว็บ', type: 'boolean', list: true, toggle: ['แสดง', 'ซ่อน'] },
    ],
    schema: z.object({
      title: z.string().trim().min(1).max(80),
      product_slug: z.string().trim().min(1).max(120),
      tier_code: z
        .string()
        .regex(/^[a-z0-9_]{2,30}$/, 'ใช้รหัสประเภทสิทธิ์ เช่น commercial')
        .nullish()
        .or(z.literal('').transform(() => null))
        .transform((v) => v ?? null),
      subtitle: textOrNull(200),
      image_path: z
        .string()
        .regex(/^banners\/[0-9a-f-]{36}\.(webp|png|jpg|avif)$/)
        .nullish()
        .or(z.literal('').transform(() => null))
        .transform((v) => v ?? null),
      badge: textOrNull(30),
      button_label: textOrNull(30),
      color: orDefault(z.enum(['lavender', 'mint', 'peach', 'pink', 'sky']), 'peach'),
      starts_at: optionalDate,
      ends_at: optionalDate,
      sort: orDefault(z.number().int(), 0),
      active: z.boolean().default(true),
    }) as unknown as z.ZodType<Record<string, unknown>>,
    search: ['title', 'product_slug'],
    order: { column: 'sort', ascending: true },
    invalidate: 'catalog:v1:*',
    softDeleteColumn: 'active',
    files: ['image_path'],
  },
};

export function getResource(key: string): ResourceConfig | null {
  return Object.hasOwn(RESOURCES, key) ? RESOURCES[key]! : null;
}
