export interface CartLine {
  id: string;
  quantity: number;
  player_uid: string;
  variant: {
    id: string;
    name: string;
    sale_price_satang: number;
    original_price_satang: number | null;
    duration_days: number | null;
    active: boolean;
    /** ราคาลดของค้างสต๊อก (ใส่ใน cart.service ← products/clearance.ts) */
    clearance?: boolean;
    product: {
      slug: string;
      name: string;
      requires_uid: boolean;
      status: string;
    };
  };
}

export interface CartView {
  id: string | null;
  lines: CartLine[];
  subtotal_satang: number;
  count: number;
}

/** ระบุเจ้าของตะกร้า: สมาชิก (userId) หรือผู้เยี่ยมชม (anonToken จาก httpOnly cookie) */
export type CartOwner = { userId: string } | { anonToken: string };
