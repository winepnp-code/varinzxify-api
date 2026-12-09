export interface LowStockItem {
  variant_id: string;
  product_id: string;
  available: number;
  low_stock_threshold: number;
}

export interface DeliveredSecret {
  order_item_id: string;
  product_name: string;
  variant_name: string;
  secrets: string[];
  units: { text: string; fields: { label: string; value: string }[] }[];
  account_expires_at: string | null;
}
