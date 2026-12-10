import type { z } from 'zod';

import { db } from '../../database/supabase.service';

import { settingSchemas } from './dtos/settings.dto';

type Schemas = typeof settingSchemas;

/**
 * อ่านค่าตั้ง 1 key ฝั่ง API (รวมค่าที่ไม่เปิดเผยหน้าร้าน) พร้อมค่าเริ่มต้นจาก settingSchemas
 * แถวไม่มี/ค่าเสีย = ใช้ค่าเริ่มต้นทั้งหมด (ไม่ล้มงาน)
 * ใช้โดย: premium (จ่ายตรง / แจ้งหมดอายุ / รายงาน) และ shared/notify/telegram.ts
 */
export async function readSetting<K extends keyof Schemas>(key: K): Promise<z.infer<Schemas[K]>> {
  const schema = settingSchemas[key] as unknown as z.ZodType<z.infer<Schemas[K]>>;
  const { data } = await db().from('store_settings').select('value').eq('key', key).maybeSingle();
  const parsed = schema.safeParse((data as { value?: unknown } | null)?.value ?? {});
  return parsed.success ? parsed.data : schema.parse({});
}
