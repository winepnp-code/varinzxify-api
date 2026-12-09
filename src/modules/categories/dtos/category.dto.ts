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
  sort: z.number().int().default(0),
  active: z.boolean().default(true),
});
