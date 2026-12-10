/**
 * คำนวณตัวเลขของ Dashboard หลังบ้าน (ฟังก์ชันล้วน ไม่แตะฐานข้อมูล → เทสต์ได้ใน admin.spec.ts)
 * ใช้โดย: admin.service.ts (salesSeries / salesMix) → หน้าเว็บ app/admin/page.tsx
 */

/** วันที่ตามเวลาไทย "YYYY-MM-DD" */
export const bangkokDay = (iso: string | Date) =>
  new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });

/**
 * รวมยอดขาย + จำนวนออเดอร์ต่อวัน และเติมวันที่ไม่มียอดเป็น 0 (กราฟไม่ขาดช่วง)
 * days = จำนวนวันย้อนหลังรวมวันนี้
 */
export function dailySeries(
  rows: { amount_satang: number; paid_at: string }[],
  days: number,
  now = new Date(),
) {
  const byDay = new Map<string, { sales_satang: number; orders: number }>();
  for (let i = days - 1; i >= 0; i--) {
    byDay.set(bangkokDay(new Date(now.getTime() - i * 86_400_000)), {
      sales_satang: 0,
      orders: 0,
    });
  }
  for (const r of rows) {
    const d = byDay.get(bangkokDay(r.paid_at));
    if (!d) continue; // นอกช่วง (เผื่อเวลาคร่อมเที่ยงคืน)
    d.sales_satang += r.amount_satang;
    d.orders += 1;
  }
  return [...byDay.entries()].map(([date, v]) => ({ date, ...v }));
}

export interface MixSlice {
  key: string;
  sales_satang: number;
  orders: number;
}

/** รวมยอดตาม key แล้วเรียงมาก → น้อย (สัดส่วนกราฟวงกลม) */
export function mixBy(
  rows: { key: string; sales_satang: number; order_id: string }[],
): MixSlice[] {
  const m = new Map<string, { sales_satang: number; orders: Set<string> }>();
  for (const r of rows) {
    const s = m.get(r.key) ?? { sales_satang: 0, orders: new Set<string>() };
    s.sales_satang += r.sales_satang;
    s.orders.add(r.order_id);
    m.set(r.key, s);
  }
  return [...m.entries()]
    .map(([key, s]) => ({
      key,
      sales_satang: s.sales_satang,
      orders: s.orders.size,
    }))
    .sort((a, b) => b.sales_satang - a.sales_satang);
}
