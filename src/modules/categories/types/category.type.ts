import type { Category } from '../../../database';

/** หมวดหมู่ 1 แถว + ข้อมูลต้นไม้ที่คำนวณแล้ว (category.tree.ts) */
export interface CategoryWithCount extends Category {
  /** จำนวนสินค้ารวมหมวดย่อยทั้งหมด */
  product_count: number;
  /** จำนวนหมวดย่อยชั้นถัดไป (> 0 = หมวดรวม: กดแล้วเข้าไปดูหมวดย่อย) */
  children_count: number;
  /** ส่วนลดที่มีผลจริง (ของตัวเอง หรือรับต่อจากหมวดแม่ใกล้สุด) */
  effective_discount: number;
}

/** แถวหลังบ้าน: รวมหมวดที่ซ่อนอยู่ + จำนวนสินค้าตรงในหมวดนี้ (ใช้ตัดสินว่าย้ายหมวดอื่นเข้ามาได้ไหม) */
export interface AdminCategory extends CategoryWithCount {
  active: boolean;
  direct_product_count: number;
  invoice_item?: string | null;
}
