import { z } from 'zod';

const uuid = z.string().uuid();
const slug = z
  .string()
  .trim()
  .min(2)
  .max(60)
  .regex(/^[a-z0-9-]+$/);

export const categoryUpsert = z.object({
  slug,
  name: z.string().trim().min(1).max(60),
  kind: z.enum(['app', 'game']).default('app'),
  icon: z.string().trim().max(40).nullish(),
  image_path: z.string().regex(/^library\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|png|jpg|avif)$/).nullish(),
  sort: z.number().int().default(0),
  active: z.boolean().default(true),
});

// หลังบ้าน /admin/categories (เพิ่มเร็วในหมวดที่เปิดอยู่ · ฟอร์มเต็มอยู่ที่ /admin/r/categories/<id>)
export const categoryCreate = z.object({
  name: z.string().trim().min(1).max(60),
  slug,
  kind: z.enum(['app', 'game', 'font', 'mobile', 'card', 'bill']).default('app'),
  parent_id: uuid.nullable().default(null),
});

export const categoryMove = z.object({ parent_id: uuid.nullable() });

export const categoryReorder = z.object({
  ids: z.array(uuid).min(1).max(500),
  /** true = เรียงกลุ่ม "หมวดแนะนำ" (featured_sort) */
  featured: z.boolean().default(false),
});

export const categoryFlags = z
  .object({
    featured: z.boolean().optional(),
    discount_percent: z.number().int().min(0).max(90).optional(),
  })
  .refine((v) => v.featured !== undefined || v.discount_percent !== undefined, {
    message: 'ไม่มีค่าที่จะแก้',
  });

export type CategoryCreate = z.infer<typeof categoryCreate>;
export type CategoryFlags = z.infer<typeof categoryFlags>;
