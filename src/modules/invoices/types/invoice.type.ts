export interface TaxInvoice {
  id: string;
  invoice_no: string;
  order_id: string;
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
