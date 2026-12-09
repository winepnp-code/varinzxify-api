export interface TaxInvoice {
  id: string;
  invoice_no: string;
  /** ใบเก่าแบบต่อคำสั่งซื้อ (ปิดขอใหม่แล้ว) · ใบใหม่จากการเติมเงินเป็น null */
  order_id: string | null;
  /** ใบจากการเติมเงิน (wallet_topups) ← คำขอ tax_requests */
  topup_id?: string | null;
  request_id?: string | null;
  buyer_type?: 'person' | 'company' | null;
  buyer_phone?: string | null;
  buyer_name: string;
  buyer_tax_id: string;
  buyer_branch: string;
  buyer_address: string;
  email: string;
  seller: {
    seller_name: string;
    seller_tax_id: string;
    seller_branch: string;
    seller_address: string;
    vat_rate?: number;
  };
  lines: { name: string; quantity: number; unit_price_satang: number }[];
  subtotal_satang: number;
  vat_rate: number;
  vat_satang: number;
  total_satang: number;
  issued_at: string;
  emailed_at: string | null;
}
