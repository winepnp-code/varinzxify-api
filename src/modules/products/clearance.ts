import { db } from '../../database/supabase.service';
import { settingSchemas } from '../settings/dtos/settings.dto';
import type { StockPushSettings } from '../settings/types/settings.type';

/**
 * ดันสินค้าค้างสต๊อก (stock_push): ตัวช่วยฝั่ง API
 * ข้อมูลมาจากฐานข้อมูล clearance_list() (migrations/20261213000100_clearance.sql)
 *   = แพ็กเกจที่เติมแล้วขายไม่หมดภายในเที่ยงคืนวันนั้น และค้างตั้งแต่ min_units ชิ้น
 * ใช้โดย:
 *   product.repository.ts → ราคาลด + ป้ายบนการ์ด/หน้าสินค้า
 *   product.service.ts    → Section "ของพร้อมส่ง จัดเต็ม" หน้าแรก
 *   cart.repository.ts    → ราคาในตะกร้า (ตรงกับราคาจริงตอนสั่งซื้อใน place_order)
 *   admin/worklist        → แจ้งเตือนหลังบ้าน
 */
export interface ClearanceRow {
  variant_id: string;
  product_id: string;
  stuck_units: number;
  available: number;
  percent: number;
  price_satang: number;
  /** เปิดดันหน้าร้านอยู่ (ราคาลดใช้จริง) */
  live: boolean;
}

/** แพ็กเกจที่ค้างสต๊อกทั้งหมด (สด ไม่ cache: ราคาต้องตรงกับตอนสั่งซื้อ) */
export async function clearanceRows(): Promise<ClearanceRow[]> {
  const { data, error } = await db().rpc('clearance_list');
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    variant_id: String(r.variant_id),
    product_id: String(r.product_id),
    stuck_units: Number(r.stuck_units ?? 0),
    available: Number(r.available ?? 0),
    percent: Number(r.percent ?? 0),
    price_satang: Number(r.price_satang ?? 0),
    live: Boolean(r.live),
  }));
}

/** เฉพาะที่ดันหน้าร้านอยู่ → Map(variant_id → แถว) ใช้แทนราคาในหน้าร้าน/ตะกร้า */
export async function liveClearance(): Promise<Map<string, ClearanceRow>> {
  const rows = await clearanceRows();
  return new Map(rows.filter((r) => r.live).map((r) => [r.variant_id, r]));
}

/** ค่าตั้ง stock_push (ไม่มี/ไม่ครบ → ใช้ค่าเริ่มต้นจาก schema) */
export async function stockPushSettings(): Promise<StockPushSettings> {
  const { data } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', 'stock_push')
    .maybeSingle();
  const parsed = settingSchemas.stock_push.safeParse(
    (data as { value: unknown } | null)?.value ?? {},
  );
  return parsed.success ? parsed.data : settingSchemas.stock_push.parse({});
}

/** สำหรับหน้าร้าน: แพ็กเกจที่ดันอยู่ + ค่าตั้ง (ข้อความป้าย/หัวข้อ) ในครั้งเดียว */
export async function storefrontClearance() {
  const [live, settings] = await Promise.all([
    liveClearance(),
    stockPushSettings(),
  ]);
  return { live, settings };
}

/**
 * ใส่ราคาลดลงในแพ็กเกจ: sale_price = ราคาลด, original_price = ราคาเดิม (แสดงขีดฆ่า)
 * ใช้ได้ทั้งแพ็กเกจในหน้าสินค้าและในตะกร้า
 */
export function applyClearance<
  T extends {
    id: string;
    sale_price_satang: number;
    original_price_satang: number | null;
  },
>(v: T, live: Map<string, ClearanceRow>): T & { clearance: boolean } {
  const c = live.get(v.id);
  if (!c) return { ...v, clearance: false };
  // ตั้งลด 0% (หรือติดต้นทุน) = แนะนำ/ติดป้ายอย่างเดียว ราคาเท่าเดิม
  if (c.price_satang >= v.sale_price_satang) return { ...v, clearance: true };
  return {
    ...v,
    original_price_satang: v.original_price_satang ?? v.sale_price_satang,
    sale_price_satang: c.price_satang,
    clearance: true,
  };
}
