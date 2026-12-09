import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

export const subscriptionService = {
  /** แพ็กเกจของฉัน + วันหมดอายุ + ปุ่มต่ออายุ */
  async listMine(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('subscriptions')
        .select(
          'id, order_item_id, starts_at, expires_at, status, item:order_items(order_id), variant:product_variants(id, name, renewable, sale_price_satang, product:products(slug, name))',
        )
        .eq('user_id', a.userId)
        .order('expires_at', { ascending: true }),
    ) as unknown as {
      id: string;
      order_item_id: string;
      starts_at: string;
      expires_at: string;
      status: string;
      /** ออเดอร์ต้นทาง → หน้าเว็บลิงก์ไปดูข้อมูลการใช้งาน */
      item: { order_id: string } | null;
      variant: {
        id: string;
        name: string;
        renewable: boolean;
        sale_price_satang: number;
        product: { slug: string; name: string };
      };
    }[];
  },
};
