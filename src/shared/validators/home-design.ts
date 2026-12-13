import { z } from 'zod';

export const HOME_TEMPLATES = [
  'lavender',
  'mint',
  'berry',
  'rose',
  'pastel-sidebar',
] as const;
export const HOME_DESIGN_BLOCKS = [
  'quick_actions',
  'categories',
  'apps',
  'games',
  'fonts',
] as const;

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const homeDesignSchema = z.discriminatedUnion('template', [
  z.strictObject({ template: z.literal('original') }),
  z.strictObject({
    template: z.enum(HOME_TEMPLATES),
    primary: color.optional(),
    accent: color.optional(),
    background: color.optional(),
    font: z.enum(['store', 'prompt', 'kanit']).optional(),
    card: z.enum(['standard', 'compact', 'cover']).optional(),
    // An omitted list uses the template defaults. Items absent from a saved list are hidden.
    blocks: z
      .array(z.enum(HOME_DESIGN_BLOCKS))
      .max(HOME_DESIGN_BLOCKS.length)
      .refine(
        (blocks) => new Set(blocks).size === blocks.length,
        'ส่วนหน้าแรกซ้ำกัน',
      )
      .optional(),
  }),
]);

export type HomeDesign = z.infer<typeof homeDesignSchema>;
export type HomeTemplate = (typeof HOME_TEMPLATES)[number];
export type HomeDesignBlock = (typeof HOME_DESIGN_BLOCKS)[number];
