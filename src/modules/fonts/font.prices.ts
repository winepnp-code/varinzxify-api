import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { invalidate } from '../../shared/cache/cache';

/**
 * ราคากลางต่อประเภทใบอนุญาต (ตั้งที่หลังบ้าน → ประเภทใบอนุญาตฟอนต์ ← admin/resources.ts font_license_tiers)
 * ← migration 20270115000000_font_tier_default_prices.sql
 *
 * syncTierPrices(): หลังแก้ราคากลาง → อัปเดตแพ็กเกจของทุกฟอนต์ที่ "ใช้ราคากลาง" (font_details.custom_prices = false)
 *   - แพ็กเกจที่มีอยู่แล้ว: เปลี่ยนราคาตามราคากลาง (ไม่แตะเปิด/ปิด เพราะฟอนต์อาจปิดบางประเภทไว้เอง)
 *   - ฟอนต์ที่ยังไม่มีแพ็กเกจของประเภทนั้น (เช่น เพิ่มประเภทใหม่): สร้างให้และเปิดขายเลย
 *   ฟอนต์ที่ติ๊ก "ตั้งราคาเอง" (เช่น ชุดฟอนต์) ไม่เปลี่ยนตาม
 * เรียกจาก admin/crud.service.ts (afterSave ของ font_license_tiers)
 */

export type TierPrice = {
  code: string;
  name: string;
  sort: number;
  default_price_satang: number | null;
  default_original_satang: number | null;
};

/** ประเภทสิทธิ์ที่เปิดอยู่ + ราคากลาง เรียงตามหน้าร้าน (sort, rank) */
export async function tierPrices(): Promise<TierPrice[]> {
  const rows = unwrap(
    await db()
      .from('font_license_tiers')
      .select('code, name, default_price_satang, default_original_satang')
      .eq('active', true)
      .order('sort')
      .order('rank'),
  ) as Omit<TierPrice, 'sort'>[];
  return rows.map((t, i) => ({ ...t, sort: i }));
}

/** ราคาเต็มใช้ได้เฉพาะเมื่อมากกว่าราคาขาย (ไม่งั้นไม่แสดงขีดฆ่า) */
export function originalOf(t: Pick<TierPrice, 'default_price_satang' | 'default_original_satang'>) {
  const price = Number(t.default_price_satang ?? 0);
  const original = Number(t.default_original_satang ?? 0);
  return price && original > price ? original : null;
}

export async function syncTierPrices(): Promise<{ updated: number; created: number }> {
  const tiers = (await tierPrices()).filter((t) => t.default_price_satang);
  if (!tiers.length) return { updated: 0, created: 0 };

  const fonts = unwrap(
    await db().from('font_details').select('product_id').eq('custom_prices', false),
  ) as { product_id: string }[];
  const ids = fonts.map((f) => f.product_id);
  if (!ids.length) return { updated: 0, created: 0 };

  const variants = unwrap(
    await db()
      .from('product_variants')
      .select('id, product_id, code, sale_price_satang, original_price_satang')
      .in('product_id', ids),
  ) as { id: string; product_id: string; code: string; sale_price_satang: number; original_price_satang: number | null }[];
  const has = new Map(variants.map((v) => [`${v.product_id}:${v.code}`, v]));

  // ราคาเดียวกันทั้งประเภท → อัปเดต 1 คำสั่งต่อประเภท (ไม่ใช่ต่อฟอนต์)
  let updated = 0;
  const create: Record<string, unknown>[] = [];
  for (const t of tiers) {
    const price = Number(t.default_price_satang);
    const original = originalOf(t);
    const stale = ids.filter((id) => {
      const v = has.get(`${id}:${t.code}`);
      const vOriginal = v?.original_price_satang == null ? null : Number(v.original_price_satang);
      return v && (Number(v.sale_price_satang) !== price || vOriginal !== original);
    });
    if (stale.length) {
      unwrap(
        await db()
          .from('product_variants')
          .update({ sale_price_satang: price, original_price_satang: original })
          .eq('code', t.code)
          .in('product_id', stale)
          .select('id'),
      );
      updated += stale.length;
    }
    for (const id of ids)
      if (!has.has(`${id}:${t.code}`))
        create.push({
          product_id: id,
          code: t.code,
          name: t.name,
          sale_price_satang: price,
          original_price_satang: original,
          delivery_mode: 'manual',
          low_stock_threshold: 3,
          active: true,
          sort: t.sort,
        });
  }
  if (create.length) unwrap(await db().from('product_variants').insert(create).select('id'));
  if (updated || create.length) await invalidate('catalog:v1:*');
  return { updated, created: create.length };
}
