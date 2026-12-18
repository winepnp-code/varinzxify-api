import { z } from 'zod';

/**
 * รูปแบบเนื้อหาคู่มือ (ใช้ร่วมกัน 2 ที่)
 * - คู่มือในโค้ด: varinzxify-client/src/content/guides/ (import type จากไฟล์นี้)
 * - บทความจากหลังบ้าน: ตาราง help_articles.blocks (ตรวจด้วย schema นี้ก่อนบันทึก)
 * เพิ่มชนิด block ใหม่: เพิ่มที่นี่ + ตัวแสดงผล varinzxify-client/src/components/features/help/guide-blocks.tsx
 */

// ลิงก์ในคู่มือ: หน้าในเว็บ (/path) หรือ https:// เท่านั้น
const link = z
  .string()
  .trim()
  .max(300)
  .refine(
    (v) =>
      (v.startsWith('/') && !v.startsWith('//')) || v.startsWith('https://'),
    'ลิงก์ต้องขึ้นต้นด้วย / หรือ https://',
  );

// ชื่อจุดบนหน้าจริงที่ "พาไปดู" จะไฮไลต์ = ค่า data-guide="..." ของปุ่มนั้น
const target = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9._-]{0,59}$/, 'ชื่อจุดใช้ a-z 0-9 . _ - เท่านั้น');

export const helpBlock = z.discriminatedUnion('type', [
  // ย่อหน้าธรรมดา
  z.object({
    type: z.literal('text'),
    text: z.string().trim().min(1).max(1000),
  }),
  // ขั้นตอน (เรียงเลขอัตโนมัติ) · href = หน้าที่ต้องไป · target = ปุ่มที่จะไฮไลต์
  z.object({
    type: z.literal('step'),
    text: z.string().trim().min(1).max(300),
    href: link.optional(),
    target: target.optional(),
  }),
  // กล่องคำแนะนำ / ข้อควรระวัง / ข้อมูลเพิ่ม
  z.object({ type: z.literal('tip'), text: z.string().trim().min(1).max(500) }),
  z.object({
    type: z.literal('warning'),
    text: z.string().trim().min(1).max(500),
  }),
  z.object({
    type: z.literal('info'),
    text: z.string().trim().min(1).max(500),
  }),
  // คำถาม-คำตอบสั้น
  z.object({
    type: z.literal('faq'),
    q: z.string().trim().min(1).max(200),
    a: z.string().trim().min(1).max(800),
  }),
]);
export type HelpBlock = z.infer<typeof helpBlock>;

export const helpAudience = z.enum(['admin', 'customer']);
export type HelpAudience = z.infer<typeof helpAudience>;

/** หัวข้อ (ชิปกรองในหน้าคู่มือ) · ชื่อไทยอยู่ที่ varinzxify-client/src/content/guides/topics.ts */
export const HELP_TOPICS = {
  admin: [
    'start',
    'sales',
    'products',
    'channels',
    'customers',
    'storefront',
    'system',
    'integrations',
  ],
  customer: ['buy', 'topup', 'claim', 'account'],
} as const satisfies Record<HelpAudience, readonly string[]>;

export const helpArticleInput = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{1,59}$/, 'slug ใช้ a-z 0-9 และ - (2–60 ตัว)'),
    audience: helpAudience,
    topic: z.string().trim().min(1).max(30),
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().max(300).default(''),
    keywords: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
    blocks: z.array(helpBlock).min(1, 'ต้องมีเนื้อหาอย่างน้อย 1 ส่วน').max(60),
    status: z.enum(['draft', 'published']).default('draft'),
    sort: z.number().int().min(-9999).max(9999).default(0),
  })
  .refine(
    (v) => (HELP_TOPICS[v.audience] as readonly string[]).includes(v.topic),
    { message: 'หัวข้อไม่ตรงกับกลุ่มผู้อ่าน', path: ['topic'] },
  );
export type HelpArticleInput = z.infer<typeof helpArticleInput>;
