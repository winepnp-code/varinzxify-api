import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import {
  errors,
  fromDbError,
  pageMeta,
  paginationSchema,
  rangeOf,
  unwrap,
} from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { SLIP_MIME } from '../payments/dtos/payment.dto';

import { balanceAdjust, topupReview, topupSubmit } from './dtos/wallet.dto';
import { missingGatewayTable } from './wallet-gateway.service';

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

async function rpc(fn: string, args: Record<string, unknown>) {
  const { data, error } = await db().rpc(fn, args);
  if (error) throw fromDbError(error) ?? error;
  return data as unknown;
}

/**
 * กระเป๋าเงินลูกค้า: เติมเงินด้วยสลิป (แอดมินอนุมัติ) → ใช้ชำระคำสั่งซื้อ
 * ทุกการเปลี่ยนยอดผ่าน RPC wallet_apply (ล็อกแถว + บันทึกประวัติ) เท่านั้น
 */
export const walletService = {
  async mine(actor: Actor | null) {
    const a = requireActor(actor);
    const [profile, tx, topups, gateway] = await Promise.all([
      db()
        .from('profiles')
        .select('balance_satang')
        .eq('id', a.userId)
        .single(),
      db()
        .from('wallet_transactions')
        .select('id, delta_satang, balance_after, reason, note, created_at')
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false })
        .limit(30),
      db()
        .from('wallet_topups')
        .select('id, amount_satang, status, note, created_at')
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false })
        .limit(10),
      db()
        .from('wallet_gateway_topups')
        .select('id, amount_satang, method, status, created_at')
        .eq('user_id', a.userId)
        .not('provider_charge_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(10),
    ]);
    return {
      balance_satang: (unwrap(profile) as { balance_satang: number })
        .balance_satang,
      transactions: tx.data ?? [],
      topups: topups.data ?? [],
      gateway_topups: (missingGatewayTable(gateway.error)
        ? []
        : unwrap(gateway)) as {
        id: string;
        amount_satang: number;
        method: 'promptpay' | 'truemoney';
        status: string;
        created_at: string;
      }[],
    };
  },

  async createTopupUpload(actor: Actor | null, contentType: string) {
    const a = requireActor(actor);
    if (!SLIP_MIME.includes(contentType as (typeof SLIP_MIME)[number]))
      throw errors.badRequest('รองรับเฉพาะไฟล์ PNG, JPG, WEBP');
    const path = `${a.userId}/topup-${Date.now()}.${EXT[contentType]}`;
    const res = await db()
      .storage.from('payment-slips')
      .createSignedUploadUrl(path);
    if (res.error) throw res.error;
    return { path, token: res.data.token, signed_url: res.data.signedUrl };
  },

  async submitTopup(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const limit = await rateLimit('checkout', `topup:${a.userId}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = topupSubmit.parse(input);
    if (!data.storage_path.startsWith(`${a.userId}/`)) throw errors.forbidden();
    const pending = await db()
      .from('wallet_topups')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', a.userId)
      .eq('status', 'pending');
    if ((pending.count ?? 0) >= 3)
      throw errors.unprocessable(
        'topup_pending_limit',
        'มีรายการรอตรวจ 3 รายการแล้ว กรุณารอแอดมินตรวจก่อน',
      );
    return unwrap(
      await db()
        .from('wallet_topups')
        .insert({ user_id: a.userId, ...data })
        .select('id, amount_satang, status, created_at')
        .single(),
    );
  },

  /** ชำระคำสั่งซื้อของตัวเองด้วยยอดเงิน (เรียกจาก paymentService.start) */
  async payOrder(userId: string, orderId: string, paymentId: string) {
    return (await rpc('pay_order_with_wallet', {
      p_order: orderId,
      p_user: userId,
      p_payment: paymentId,
    })) as boolean;
  },

  /* ------------------------------ หลังบ้าน */
  async topupQueue(actor: Actor | null, status: string) {
    requirePermission(actor, 'payments.manage');
    return unwrap(
      await db()
        .from('wallet_topups')
        .select(
          'id, amount_satang, storage_path, status, note, created_at, reviewed_at, user:profiles!wallet_topups_user_id_fkey(id, customer_code, display_name, email)',
        )
        .eq('status', status)
        .order('created_at', { ascending: status === 'pending' })
        .limit(100),
    ) as unknown as {
      id: string;
      amount_satang: number;
      storage_path: string;
      status: string;
      note: string | null;
      created_at: string;
      reviewed_at: string | null;
      user: {
        id: string;
        customer_code: string;
        display_name: string | null;
        email: string | null;
      };
    }[];
  },

  async reviewTopup(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'payments.manage');
    const data = topupReview.parse(input);
    const changed = (await rpc('review_topup', {
      p_id: data.topup_id,
      p_approve: data.decision === 'approve',
      p_actor: a.userId,
      p_note: data.note ?? null,
    })) as boolean;
    if (!changed)
      throw errors.conflict('already_reviewed', 'รายการนี้ถูกตรวจไปแล้ว');
    return { ok: true };
  },

  async adjust(actor: Actor | null, userId: string, input: unknown) {
    const a = requirePermission(actor, 'customers.manage');
    const data = balanceAdjust.parse(input);
    // แบบตั้งยอดใหม่ (หน้าลูกค้า balance-editor.tsx) → wallet_set คำนวณส่วนต่าง + กันยอดชนกัน
    if ('set_satang' in data) {
      const balance = (await rpc('wallet_set', {
        p_user: userId,
        p_target: data.set_satang,
        p_expected: data.expected_satang,
        p_reason: data.credit ? 'refund' : 'adjust',
        p_note: data.note ?? null,
        p_actor: a.userId,
      })) as number;
      return { balance_satang: Number(balance) };
    }
    // แบบเพิ่ม/หักเป็นส่วนต่าง (แบบเดิม)
    const balance = (await rpc('wallet_apply', {
      p_user: userId,
      p_delta: data.delta_satang,
      p_reason: data.kind, // adjust = ปรับยอด · refund = คืนเครดิต
      p_ref: null,
      p_note: data.note ?? null, // หมายเหตุไม่บังคับ
      p_actor: a.userId,
    })) as number;
    return { balance_satang: Number(balance) };
  },

  async history(
    actor: Actor | null,
    userId: string,
    params: Record<string, unknown>,
  ) {
    requirePermission(actor, 'customers.read');
    const page = paginationSchema.parse({ pageSize: 20, ...params });
    const { data, error, count } = await db()
      .from('wallet_transactions')
      .select('id, delta_satang, balance_after, reason, note, created_at', {
        count: 'exact',
      })
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(...rangeOf(page));
    if (error) throw error;
    return { items: data ?? [], meta: pageMeta(page, count ?? 0) };
  },
};
