import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import type { LowStockItem } from './types/inventory.type';

export const inventoryRepository = {
  async insertMany(
    rows: {
      variant_id: string;
      secret_ciphertext: string;
      account_expires_at: string | null;
      batch_label: string | null;
      created_by: string;
    }[],
  ) {
    // แบ่งชุดละ 500 แถวเพื่อไม่ให้คำขอใหญ่เกิน
    let inserted = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      unwrap(await db().from('inventory').insert(chunk).select('id'));
      inserted += chunk.length;
    }
    return inserted;
  },

  async lowStock(): Promise<LowStockItem[]> {
    const rows = unwrap(
      await db()
        .from('variant_stock')
        .select('variant_id, product_id, available, low_stock_threshold')
        .not('available', 'is', null),
    ) as LowStockItem[];
    return rows.filter((r) => r.available <= r.low_stock_threshold);
  },

  /** ข้อมูลส่งมอบของ order item — ใช้หลังตรวจความเป็นเจ้าของแล้วเท่านั้น */
  async deliveredFor(orderItemId: string) {
    const item = unwrap(
      await db()
        .from('order_items')
        .select(
          'id, delivered_at, order:orders(user_id, email, status), variant:product_variants(name, product:products(name))',
        )
        .eq('id', orderItemId)
        .single(),
      'รายการ',
    ) as unknown as {
      id: string;
      delivered_at: string | null;
      order: { user_id: string | null; email: string; status: string };
      variant: { name: string; product: { name: string } };
    };
    const secrets = unwrap(
      await db()
        .from('inventory')
        .select('secret_ciphertext, account_expires_at, structured_delivery')
        .eq('delivered_order_item_id', orderItemId)
        .eq('status', 'delivered')
        .order('created_at')
        .order('id'),
    ) as {
      secret_ciphertext: string;
      account_expires_at: string | null;
      structured_delivery: boolean;
    }[];
    return { item, secrets };
  },
};
