import type { OrderStatus } from '../../../database';

export interface OrderItemView {
  id: string;
  quantity: number;
  unit_price_satang: number;
  player_uid: string | null;
  player_server?: string | null;
  /** จ่ายบิล: ยอดบิลไม่รวมค่าบริการ (ประเภทอื่น = null) */
  bill_amount_satang?: number | null;
  requires_delivery_login?: boolean;
  delivery_mode_snapshot?: 'inventory' | 'manual' | 'provider' | null;
  game_delivery?: {
    status: 'queued' | 'processing' | 'succeeded' | 'review';
  } | null;
  line_sticker_delivery?: { status: 'queued' | 'processing' | 'succeeded' | 'review' | 'refunded' } | null;
  delivered_at: string | null;
  delivery_note: string | null;
  variant: {
    name: string;
    duration_days: number | null;
    /** วันรับประกันนับจากส่งมอบ (null/0 = ไม่มีประกัน) → หน้า /support กรองรายการที่เคลมได้ (กติกาเดียวกับ support.service.ts) */
    warranty_days?: number | null;
    lead_days_min: number | null;
    lead_days_max: number | null;
    /** มีค่า = แพ็กเกจแอปพรีเมียม (ข้อมูลรับสินค้าอยู่ที่ /premium/orders/:id/delivery) */
    form_template_id?: string | null;
    product: { slug: string; name: string; kind?: string };
  };
}

export interface OrderView {
  id: string;
  order_no: string;
  kind: 'purchase' | 'membership';
  email: string;
  status: OrderStatus;
  subtotal_satang: number;
  discount_satang: number;
  amount_satang: number;
  payment_method: string;
  reserved_until: string | null;
  paid_at: string | null;
  delivered_at: string | null;
  created_at: string;
  items: OrderItemView[];
  payments: {
    id: string;
    method: string;
    status: string;
    qr_url: string | null;
    authorize_uri: string | null;
    expires_at: string | null;
  }[];
}

export interface CheckoutResult {
  order_id: string;
  order_no: string;
  amount_satang: number;
  next:
    | { type: 'qr'; qr_url: string; expires_at: string | null }
    | { type: 'redirect'; url: string }
    | { type: 'bank_transfer'; payment_id: string }
    | { type: 'paid' };
}
