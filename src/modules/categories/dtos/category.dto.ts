import { z } from 'zod';

export const categoryUpsert = z.object({
  slug: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().trim().min(1).max(60),
  kind: z.enum(['app', 'game']).default('app'),
  icon: z.string().trim().max(40).nullish(),
  image_path: z.string().regex(/^library\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|png|jpg|avif)$/).nullish(),
  sort: z.number().int().default(0),
  active: z.boolean().default(true),
});
