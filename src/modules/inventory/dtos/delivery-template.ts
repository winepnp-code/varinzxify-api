import { z } from 'zod';

export const fieldKey = z
  .string()
  .regex(/^[a-z_][a-z0-9_]{0,31}$/)
  .refine((key) => key !== 'account_expires_at');
const tags = /\{\{([a-z_][a-z0-9_]*)\}\}/g;
export const deliveryTemplate = z
  .object({
    fields: z
      .array(
        z.object({
          key: fieldKey,
          label: z.string().trim().min(1).max(60),
          required: z.boolean(),
        }),
      )
      .min(1)
      .max(16),
    text: z.string().trim().min(1).max(2000),
  })
  .superRefine(({ fields, text }, ctx) => {
    const keys = new Set(fields.map((field) => field.key));
    const tokens = [...text.matchAll(tags)].map((m) => m[1]!);
    if (
      keys.size !== fields.length ||
      tokens.some((id) => !keys.has(id)) ||
      fields.some((field) => !tokens.includes(field.key)) ||
      /\{\{|\}\}/.test(text.replace(tags, ''))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'ใช้ตัวแทน {{ชื่อช่อง}} ที่ประกาศไว้ให้ครบและใช้ชื่อช่องไม่ซ้ำกัน',
      });
    }
  });
export type DeliveryTemplate = z.infer<typeof deliveryTemplate>;

export const deliveryFields = z.record(fieldKey, z.string().max(2000));

export function formatDelivery(
  template: DeliveryTemplate,
  values: z.infer<typeof deliveryFields>,
) {
  const fields = template.fields.map(({ key, label, required }) => {
    const value = Object.hasOwn(values, key) ? values[key]! : '';
    if (required && !value.trim()) throw new Error(`กรอก${label}`);
    return { label, value };
  });
  if (
    Object.keys(values).some(
      (key) => !template.fields.some((field) => field.key === key),
    )
  ) {
    throw new Error('พบช่องข้อมูลที่ไม่มีในแบบฟอร์ม');
  }
  const text = template.text.replace(tags, (_, key: string) =>
    Object.hasOwn(values, key) ? values[key]! : '',
  );
  if (!text.trim() || text.length > 6000)
    throw new Error('ข้อความส่งมอบต้องมีข้อมูลและยาวไม่เกิน 6,000 ตัวอักษร');
  return { version: 1, fields, text };
}

export const storedDelivery = z.object({
  version: z.literal(1),
  fields: z.array(z.object({ label: z.string(), value: z.string() })),
  text: z.string(),
});
