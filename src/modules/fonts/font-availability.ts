import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

/** สวิตช์สิทธิ์กลางมีผลเฉพาะสินค้าฟอนต์ ไม่ทับสวิตช์รายแพ็กเกจหรือรหัสส่งอีเมลแบบเดิม */
export async function disabledFontTiers(): Promise<Set<string>> {
  const rows = unwrap(
    await db().from('font_license_tiers').select('code').eq('active', false),
  ) as { code: string }[];
  return new Set(rows.map((row) => row.code));
}
