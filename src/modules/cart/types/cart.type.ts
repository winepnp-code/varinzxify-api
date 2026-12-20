export interface CartLine {
  id: string;
  quantity: number;
  player_uid: string;
  player_server: string;
  /** อัปเกรดสิทธิ์ฟอนต์: id ใบเดิม (ราคาในบรรทัดนี้ = ส่วนต่าง) · null = ซื้อปกติ */
  font_upgrade_from: string | null;
  /** เลขใบเดิมที่จะอัปเกรด (ใส่ใน cart.service ให้หน้าตะกร้าแสดง) */
  upgrade_license_no?: string | null;
  variant: {
    id: string;
    name: string;
    sale_price_satang: number;
    original_price_satang: number | null;
    duration_days: number | null;
    active: boolean;
    delivery_mode: 'inventory' | 'manual' | 'provider';
    /** ราคาลดของค้างสต๊อก (ใส่ใน cart.service ← products/clearance.ts) */
    clearance?: boolean;
    product: {
      images?: { storage_path: string; sort: number }[];
      slug: string;
      name: string;
      requires_uid: boolean;
      status: string;
      /** app/game/font (ร้านฟอนต์ใช้ดูว่าต้องคิดโปรฟอนต์ไหม) */
      kind?: string;
    };
  };
}

/** ส่วนลดโปรร้านฟอนต์ (จับคู่/ซื้อครบ N ฟอนต์) ← ฟังก์ชันฐานข้อมูล font_deal_discount (ตัวเดียวกับ place_order) */
export interface CartFontDeal {
  discount_satang: number;
  applied: { deal_id: string; title: string; qty: number; times: number; saving_satang: number }[];
}

export interface CartView {
  id: string | null;
  lines: CartLine[];
  subtotal_satang: number;
  count: number;
  /** มีฟอนต์ในตะกร้าและเข้าโปร = ส่วนลด (ยอดจริงคิดอีกครั้งตอนสั่งซื้อ) · ไม่มี = null */
  font_deal?: CartFontDeal | null;
}

/** ระบุเจ้าของตะกร้า: สมาชิก (userId) หรือผู้เยี่ยมชม (anonToken จาก httpOnly cookie) */
export type CartOwner = { userId: string } | { anonToken: string };
