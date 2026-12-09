import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

export const paymentRepository = {
  async create(row: {
    order_id: string;
    method: string;
    provider: string;
    amount_satang: number;
    provider_charge_id?: string | null;
    qr_url?: string | null;
    authorize_uri?: string | null;
    expires_at?: string | null;
  }) {
    return unwrap(
      await db().from('payments').insert(row).select('id').single(),
    ) as { id: string };
  },

  async byChargeId(chargeId: string) {
    const { data, error } = await db()
      .from('payments')
      .select('id, order_id, amount_satang, status')
      .eq('provider_charge_id', chargeId)
      .maybeSingle();
    if (error) throw error;
    return data as {
      id: string;
      order_id: string;
      amount_satang: number;
      status: string;
    } | null;
  },

  async markPaid(
    orderId: string,
    paymentId: string,
    amount: number,
  ): Promise<boolean> {
    return unwrap(
      await db().rpc('mark_order_paid', {
        p_order: orderId,
        p_payment: paymentId,
        p_amount: amount,
      }),
    ) as boolean;
  },

  async setStatus(
    paymentId: string,
    status: 'failed' | 'expired' | 'refunded',
  ) {
    const { error } = await db()
      .from('payments')
      .update({ status })
      .eq('id', paymentId)
      .eq('status', 'pending');
    if (error) throw error;
  },

  async releaseOrder(
    orderId: string,
    status: 'expired' | 'failed' | 'cancelled',
  ) {
    return unwrap(
      await db().rpc('release_order_stock', {
        p_order: orderId,
        p_status: status,
      }),
    ) as boolean;
  },

  async forgetEvent(id: string) {
    await db().from('payment_events').delete().eq('id', id);
  },

  /** กันรับ event ซ้ำ: insert สำเร็จ = ครั้งแรก */
  async recordEvent(
    id: string,
    provider: string,
    type: string,
    paymentId: string | null,
  ): Promise<boolean> {
    const { error } = await db()
      .from('payment_events')
      .insert({ id, provider, type, payment_id: paymentId });
    if (!error) return true;
    if (error.code === '23505') return false;
    throw error;
  },
};
