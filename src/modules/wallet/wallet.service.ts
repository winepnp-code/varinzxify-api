import { z } from 'zod';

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
import { requireEnv } from '../../config/env.validation';
import {
  decryptSecret,
  sha256,
} from '../../shared/security/services/crypto.service';
import { SLIP_MIME } from '../payments/dtos/payment.dto';
import { settingsService } from '../settings';
import { isLocalSupabase } from '../../database/supabase-admin';
import { creditQuote, creditRules } from './credit-rules';
import { queueBalanceAlert, sendTopupAlertsSoon } from './topup-alerts';

import {
  balanceAdjust,
  giftTopupSubmit,
  topupReview,
  topupSubmit,
} from './dtos/wallet.dto';
import { missingGatewayTable } from './wallet-gateway.service';
import { assertUploadedFile } from '../../shared/security/upload-check';

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

function requireWalletAccess(actor: Actor | null) {
  const a = requireActor(actor);
  if (!a.permissions.has('wallet.manage') && !a.permissions.has('payments.manage'))
    throw errors.forbidden();
  return a;
}

function requireBalanceAccess(actor: Actor | null) {
  const a = requireActor(actor);
  if (!a.permissions.has('wallet.manage') && !a.permissions.has('customers.manage'))
    throw errors.forbidden();
  return a;
}

async function rpc(fn: string, args: Record<string, unknown>) {
  const { data, error } = await db().rpc(fn, args);
  if (error) throw fromDbError(error) ?? error;
  return data as unknown;
}

async function assertCanSubmitTopup(userId: string) {
  const limit = await rateLimit('checkout', `topup:${userId}`);
  if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
  const pending = await db()
    .from('wallet_topups')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('status', 'pending');
  if (pending.error) throw pending.error;
  if ((pending.count ?? 0) >= 3)
    throw errors.unprocessable(
      'topup_pending_limit',
      'มีรายการรอตรวจ 3 รายการแล้ว กรุณารอแอดมินตรวจก่อน',
    );
}

export async function walletGiftEnabled() {
  const { payment_info } = await settingsService.getPublic();
  return (
    process.env.NODE_ENV !== 'production' && isLocalSupabase() && process.env.WALLET_GIFT_DEMO === 'true' && payment_info?.wallet_gift === true
  );
}

export function bankAccounts(info: Awaited<ReturnType<typeof settingsService.getPublic>>['payment_info']) {
  const accounts = info?.accounts?.length
    ? info.accounts.filter((row) => row.enabled && row.bank !== 'promptpay' && row.bank !== 'truemoney').map((row) => row.account_no)
    : [info?.account_no ?? ''];
  return accounts.map((account) => account.replace(/\D/g, '')).filter((account) => account.length >= 6);
}

async function assertBankTopupEnabled() {
  const { payment_info } = await settingsService.getPublic();
  if (payment_info?.bank_transfer === false) throw errors.featureOff();
}

/** ช่องทางเติมเงิน: promptpay = สแกนจ่าย · bank = แนบสลิป · gift = ซองทรูมันนี่ · truemoney = จ่ายผ่านแอปทรูมันนี่ */
type TopupMethod = 'promptpay' | 'truemoney' | 'bank' | 'gift';

/**
 * หาช่องทางจากรายการเติมเงินต้นทาง (ref_id ในประวัติเงิน) — ใช้ใน topupSummary
 * ตารางไหนอ่านไม่ได้ก็ข้าม: ยอดเงินยังแสดงได้ แค่ไม่รู้ช่องทาง
 */
async function topupMethods(ids: string[]) {
  const methods = new Map<string, TopupMethod>();
  if (!ids.length) return methods;
  const [manual, gateway] = await Promise.all([
    db().from('wallet_topups').select('id, storage_path').in('id', ids),
    db().from('wallet_gateway_topups').select('id, method').in('id', ids),
  ]);
  for (const r of (manual.data ?? []) as { id: string; storage_path: string | null }[])
    methods.set(r.id, r.storage_path ? 'bank' : 'gift');
  for (const r of (gateway.data ?? []) as { id: string; method: 'promptpay' | 'truemoney' }[])
    methods.set(r.id, r.method);
  return methods;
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
        .select('id, amount_satang, fee_satang, fee_bps, status, note, created_at, storage_path, review_reason')
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false })
        .limit(10),
      db()
        .from('wallet_gateway_topups')
        .select('id, amount_satang, fee_satang, fee_bps, method, status, created_at, expires_at, provider_charge_id')
        .eq('user_id', a.userId)
        .not('provider_charge_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(10),
    ]);
    return {
      balance_satang: (unwrap(profile) as { balance_satang: number })
        .balance_satang,
      transactions: tx.data ?? [],
      topups: ((topups.data ?? []) as {
        id: string; amount_satang: number; fee_satang: number; fee_bps: number; storage_path: string | null;
        status: string; note: string | null; review_reason: string | null; created_at: string;
      }[]).map(({ storage_path, ...row }) => ({ ...row, method: storage_path ? 'bank' as const : 'gift' as const })),
      gateway_topups: (missingGatewayTable(gateway.error)
        ? []
        : unwrap(gateway) as {
        id: string;
        amount_satang: number;
        fee_satang: number;
        fee_bps: number;
        method: 'promptpay' | 'truemoney';
        status: string;
        created_at: string;
        expires_at: string | null;
        provider_charge_id: string | null;
      }[]).map(({ expires_at, provider_charge_id, ...row }) => ({ ...row,
        reference_no: provider_charge_id,
        status: row.status === 'pending' && expires_at && Date.parse(expires_at) <= Date.now() ? 'expired' : row.status,
      })),
    };
  },

  async createTopupUpload(actor: Actor | null, contentType: string) {
    const a = requireActor(actor);
    await assertBankTopupEnabled();
    if (!SLIP_MIME.includes(contentType as (typeof SLIP_MIME)[number]))
      throw errors.badRequest('รองรับเฉพาะไฟล์ PNG, JPG, WEBP');
    // กันพาธซ้ำเมื่อขอลิงก์อัปโหลดหลายครั้งในมิลลิวินาทีเดียวกัน
    const path = `${a.userId}/topup-${crypto.randomUUID()}.${EXT[contentType]}`;
    const res = await db()
      .storage.from('payment-slips')
      .createSignedUploadUrl(path);
    if (res.error) throw res.error;
    return { path, token: res.data.token, signed_url: res.data.signedUrl };
  },

  async submitTopup(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    await assertBankTopupEnabled();
    await assertCanSubmitTopup(a.userId);
    const { expected_fee_satang, ...data } = topupSubmit.parse(input);
    if (!data.storage_path.startsWith(`${a.userId}/`)) throw errors.forbidden();
    // ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (shared/security/upload-check.ts)
    await assertUploadedFile('payment-slips', data.storage_path, { userId: a.userId });
    const info = (await settingsService.getPublic()).payment_info;
    const { fee_bps, fee_satang } = creditQuote(creditRules.parse(info?.wallet_credit ?? {}), 'bank', data.amount_satang);
    if (expected_fee_satang !== undefined && expected_fee_satang !== fee_satang)
      throw errors.conflict('fee_changed', 'ค่าธรรมเนียมเปลี่ยน กรุณากลับไปตรวจยอดอีกครั้ง');
    const fields = 'id, amount_satang, fee_bps, fee_satang, status, created_at';
    const result = await db()
        .from('wallet_topups')
        .insert({ user_id: a.userId, ...data, fee_bps, fee_satang, receiver_accounts: bankAccounts(info) })
        .select(fields).single();
    if (result.error?.code === '23505') {
      const existing = await db().from('wallet_topups').select(fields).eq('user_id', a.userId)
        .eq(data.request_id ? 'request_id' : 'storage_path', data.request_id ?? data.storage_path).maybeSingle();
      if (existing.data && existing.data.amount_satang === data.amount_satang) return existing.data;
      throw errors.conflict('topup_duplicate', 'รายการเติมเงินนี้ถูกส่งแล้ว');
    }
    sendTopupAlertsSoon(); // แจ้งร้าน: สลิปรอตรวจ
    return unwrap(result);
  },

  async giftTopup(actor: Actor | null, input: unknown, confirm: boolean) {
    const a = requireActor(actor);
    if (!(await walletGiftEnabled())) throw errors.featureOff();
    const { gift_url, expected_fee_satang } = giftTopupSubmit.parse(input);
    const code = new URL(gift_url).searchParams.get('v')!;
    if (code === 'demoExpired200') throw errors.conflict('gift_expired', 'ซองนี้หมดอายุแล้ว');
    if (code === 'demoUsed200') throw errors.conflict('gift_already_submitted', 'ซองนี้ถูกใช้แล้ว');
    if (!/^demoCredit200[A-Za-z0-9_-]{8,60}$/.test(code)) throw errors.badRequest('ลิงก์นี้ใช้ในโหมดทดสอบไม่ได้');
    const gift_hash = sha256(gift_url);
    const known = await db().from('wallet_topups').select('id').eq('gift_hash', gift_hash).maybeSingle();
    if (known.error) throw known.error;
    if (known.data) throw errors.conflict('gift_already_submitted', 'ซองนี้ถูกใช้แล้ว');
    const fees = creditQuote(creditRules.parse((await settingsService.getPublic()).payment_info?.wallet_credit ?? {}), 'gift', 20000);
    if (!confirm) return { ...fees, id: null, status: 'ready' as const };
    if (expected_fee_satang !== fees.fee_satang) throw errors.conflict('fee_changed', 'กรุณาตรวจยอดและยืนยันค่าธรรมเนียมใหม่');
    const saved = await db().rpc('credit_wallet_demo_gift', {
      p_user: a.userId, p_hash: gift_hash, p_amount: fees.amount_satang, p_bps: fees.fee_bps, p_fee: fees.fee_satang,
    });
    if (saved.error?.code === '23505')
      throw errors.conflict('gift_already_submitted', 'ซองนี้ถูกใช้แล้ว');
    const id = unwrap(saved) as string;
    sendTopupAlertsSoon();
    return { ...fees, id, status: 'approved' as const };
  },

  async quote(actor: Actor | null, input: unknown) {
    requireActor(actor);
    const { method, amount_satang } = z.object({ method: z.enum(['bank', 'promptpay']), amount_satang: z.number().int() }).parse(input);
    return creditQuote(creditRules.parse((await settingsService.getPublic()).payment_info?.wallet_credit ?? {}), method, amount_satang);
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
  async topupQueue(actor: Actor | null, status: string, search?: string) {
    requireWalletAccess(actor);
    const target = z.string().trim().max(128).regex(/^[\w.@+-]*$/).parse(search ?? '');
    let query = db().from('wallet_topups').select(
      'id, amount_satang, fee_satang, fee_bps, trans_ref, review_reason, storage_path, gift_link_enc, status, note, created_at, reviewed_at, user:profiles!wallet_topups_user_id_fkey!inner(id, customer_code, display_name, email), reviewer:profiles!wallet_topups_reviewed_by_fkey(display_name,email)',
    ).eq('status', status);
    if (target) query = z.uuid().safeParse(target).success ? query.eq('id', target)
      : target.includes('@') ? query.eq('user.email', target.toLowerCase()) : query.eq('trans_ref', target.toUpperCase());
    const rows = unwrap(
      await query.order('created_at', { ascending: status === 'pending' }).limit(100),
    ) as unknown as {
      id: string;
      amount_satang: number;
      fee_satang: number;
      fee_bps: number;
      trans_ref: string | null;
      review_reason: string | null;
      reviewer: { display_name: string | null; email: string | null } | null;
      storage_path: string | null;
      gift_link_enc: string | null;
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
    return rows.map(({ gift_link_enc, ...row }) => ({
      ...row,
      gift_url: gift_link_enc
        ? decryptSecret(gift_link_enc, requireEnv('INVENTORY_ENCRYPTION_KEY'))
        : null,
    }));
  },

  async qrQueue(actor: Actor | null, search?: string) {
    requireWalletAccess(actor);
    const target = z.string().trim().max(128).regex(/^[\w.@+-]*$/).parse(search ?? '');
    let query = db().from('wallet_gateway_topups').select('id, amount_satang, fee_satang, verified_amount_satang, provider_charge_id, external_ref, review_reason, review_note, reviewed_at, user:profiles!wallet_gateway_topups_user_id_fkey!inner(email), reviewer:profiles!wallet_gateway_topups_reviewed_by_fkey(display_name,email)').eq('status','reconcile');
    if (target) query = z.uuid().safeParse(target).success ? query.eq('id',target)
      : target.includes('@') ? query.eq('user.email', target.toLowerCase()) : query.or(`provider_charge_id.eq.${target},external_ref.eq.${target}`);
    return unwrap(await query.order('created_at',{ascending:false}).limit(100)) as unknown as {
      id: string; amount_satang: number; fee_satang: number; verified_amount_satang: number | null;
      provider_charge_id: string; external_ref: string | null; review_reason: string; review_note: string | null;
      reviewed_at: string | null; user: { email: string | null };
      reviewer: { display_name: string | null; email: string | null } | null;
    }[];
  },

  async reviewQr(actor: Actor | null, id: string, input: unknown) {
    const admin = requireWalletAccess(actor);
    const { note } = z.object({ note: z.string().trim().min(1).max(300) }).parse(input);
    const { data, error } = await db().from('wallet_gateway_topups')
      .update({ review_note: note, reviewed_by: admin.userId, reviewed_at: new Date().toISOString() })
      .eq('id', z.uuid().parse(id)).eq('status','reconcile').is('reviewed_at',null).select('id').maybeSingle();
    if (error) throw error;
    if (!data) throw errors.conflict('already_reviewed', 'รายการนี้ถูกตรวจไปแล้ว');
    return { ok: true };
  },

  async reviewTopup(actor: Actor | null, input: unknown) {
    const a = requireWalletAccess(actor);
    const data = topupReview.parse(input);
    const topup = unwrap(await db().from('wallet_topups').select('storage_path, amount_satang, status, receiver_accounts').eq('id', data.topup_id).maybeSingle(), 'รายการเติมเงิน') as { storage_path: string | null; amount_satang: number; status: string; receiver_accounts: string[] };
    if (topup.status !== 'pending') throw errors.conflict('already_reviewed', 'รายการนี้ถูกตรวจไปแล้ว');
    if (data.decision === 'approve' && topup.storage_path) {
      const accounts = topup.receiver_accounts?.length ? topup.receiver_accounts : bankAccounts((await settingsService.getPublic()).payment_info);
      if (!data.trans_ref || !data.transferred_at || !data.receiver_account || data.verified_amount_satang !== topup.amount_satang ||
        !accounts.includes(data.receiver_account.replace(/\D/g, '')))
        throw errors.badRequest('ตรวจยอดที่ได้รับ เลขบัญชี วันเวลา และเลขธุรกรรมจากธนาคารให้ครบ');
    }
    const result = await db().rpc('review_credit_topup', {
      p_id: data.topup_id,
      p_approve: data.decision === 'approve',
      p_actor: a.userId,
      p_note: data.note ?? null,
      p_trans_ref: data.trans_ref ?? null,
      p_verified_at: data.transferred_at ?? null,
    });
    if (result.error?.code === '23505') throw errors.conflict('transfer_reused', 'เลขธุรกรรมนี้ถูกใช้แล้ว');
    if (result.error?.message.includes('invalid_bank_transfer_evidence')) throw errors.badRequest('วันเวลาธุรกรรมอยู่นอกช่วงที่รับตรวจ');
    const changed = unwrap(result) as boolean;
    if (!changed)
      throw errors.conflict('already_reviewed', 'รายการนี้ถูกตรวจไปแล้ว');
    if (data.decision === 'approve') sendTopupAlertsSoon(); // แจ้งร้าน: เงินเข้ากระเป๋าแล้ว
    return { ok: true };
  },

  async adjust(actor: Actor | null, userId: string, input: unknown) {
    const a = requireBalanceAccess(actor);
    // ปรับยอดตัวเองได้เฉพาะเจ้าของร้าน (หน้าเว็บซ่อนปุ่มตามกติกาเดียวกัน: member-role.ts memberAccess)
    if (a.userId === userId && !a.roles.includes('super_admin'))
      throw errors.unprocessable('self_balance', 'ปรับยอดเงินของตัวเองไม่ได้ ให้เจ้าของร้านปรับให้');
    const data = balanceAdjust.parse(input);
    // แจ้ง Telegram ทุกครั้งที่ปรับสำเร็จ (topup-alerts.ts)
    const done = async (balance: number, deltaSatang: number, refund: boolean) => {
      await queueBalanceAlert({ actorId: a.userId, userId, deltaSatang, balanceSatang: balance, refund });
      sendTopupAlertsSoon();
      return { balance_satang: balance };
    };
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
      return done(Number(balance), data.set_satang - data.expected_satang, data.credit);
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
    return done(Number(balance), data.delta_satang, data.kind === 'refund');
  },

  /** GET /admin/customers/:id/topups — ยอดเติมเงินทั้งหมด + 8 ครั้งล่าสุดพร้อมช่องทาง (แผงจัดการสมาชิก) */
  async topupSummary(actor: Actor | null, userId: string) {
    requirePermission(actor, 'customers.read');
    const STEP = 1000; // Supabase คืนได้ไม่เกิน 1000 แถวต่อครั้ง → อ่านทีละช่วงจนหมด
    let total = 0;
    let recent: { id: string; delta_satang: number; created_at: string; ref_id: string | null }[] = [];
    for (let from = 0; ; from += STEP) {
      const { data, error } = await db()
        .from('wallet_transactions')
        .select('id, delta_satang, created_at, ref_id')
        .eq('user_id', userId)
        .eq('reason', 'topup')
        .order('created_at', { ascending: false })
        .order('id')
        .range(from, from + STEP - 1);
      if (error) throw error;
      const rows = (data ?? []) as typeof recent;
      if (from === 0) recent = rows.slice(0, 8);
      for (const r of rows) total += Number(r.delta_satang);
      if (rows.length < STEP) break;
    }
    const methods = await topupMethods(recent.flatMap((r) => r.ref_id ?? []));
    return {
      total_satang: total,
      recent: recent.map(({ ref_id, ...row }) => ({
        ...row,
        method: (ref_id && methods.get(ref_id)) || null,
      })),
    };
  },

  /**
   * GET /admin/customers/:id/wallet — ประวัติเงิน + ใครเป็นคนทำ (actor)
   *   ?manual=1 = เฉพาะที่ทีมงานเพิ่ม/หัก/คืนเครดิตเอง (ไม่มีออเดอร์หรือรายการเติมเงินต้นทาง)
   */
  async history(
    actor: Actor | null,
    userId: string,
    params: Record<string, unknown>,
  ) {
    requirePermission(actor, 'customers.read');
    const page = paginationSchema.parse({ pageSize: 20, ...params });
    let query = db()
      .from('wallet_transactions')
      .select(
        'id, delta_satang, balance_after, reason, note, created_at, ref_id, actor:profiles!wallet_transactions_actor_id_fkey(display_name, username, customer_code)',
        { count: 'exact' },
      )
      .eq('user_id', userId);
    if (params.manual === '1')
      query = query.in('reason', ['adjust', 'refund']).is('ref_id', null);
    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(...rangeOf(page));
    if (error) throw error;
    const items = (data ?? []) as unknown as {
      id: string;
      delta_satang: number;
      balance_after: number;
      reason: string;
      note: string | null;
      created_at: string;
      ref_id: string | null;
      actor: { display_name: string | null; username: string | null; customer_code: string } | null;
    }[];
    return { items, meta: pageMeta(page, count ?? 0) };
  },
};
