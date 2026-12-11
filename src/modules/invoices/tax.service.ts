import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import { errors, fromDbError, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import {
  sendTaxInvoiceEmail,
  sendTaxInvoiceVoidedEmail,
} from '../../shared/mail/email.service';
import {
  isValidThaiTaxId,
  taxProfileInput,
  taxRequestInput,
} from '../../shared/validators/forms';
import { z } from 'zod';

import { invoiceRepository } from './invoice.repository';
import {
  deliverTaxInvoice,
  ensureInvoicePdf,
  signedInvoicePdf,
} from './tax-document';
import {
  itemForCategory,
  TAX_ITEM_CODES,
  TAX_ITEMS,
  type TaxItemCode,
  taxItemLabel,
} from './tax-items';

/**
 * ระบบขอใบกำกับภาษีจาก "การเติมเงินด้วยสลิป" (ยอด ≥ 1,000 บาท ตั้งได้ที่ tax.min_topup_satang)
 *
 *   ลูกค้า:  เลือกรายการเติมเงินที่อนุมัติแล้ว → กรอก/เลือกข้อมูลภาษีที่บันทึกไว้ → ดูตัวอย่าง → ส่งคำขอ
 *   ระบบ:   issue_tax_request() ตรวจข้อมูลและออกเลขที่ทันที → สร้าง PDF · ลูกค้าดาวน์โหลด/ส่งอีเมลเอง
 *   แอดมิน: คิวเดิมยังรองรับคำขอเก่าที่รอตรวจ และยกเลิกใบที่ออกแล้ว
 *   ลูกค้าดูเอกสารที่ /account/tax-invoices/[id] + ดาวน์โหลด PDF ต้นฉบับ (GET /tax/invoices/:id/pdf)
 *
 * ตาราง: tax_requests, tax_profiles, tax_invoices (migrations/20261215000000_tax_requests.sql)
 * endpoint: tax.controller.ts · เอกสาร API: README.md ในโฟลเดอร์นี้
 */

const REQUEST_COLUMNS =
  'id, topup_id, amount_satang, buyer_type, buyer_name, buyer_tax_id, branch_type, branch_no, buyer_address, email, phone, note, suggested_item, item, status, admin_note, invoice_id, reviewed_at, created_at, updated_at';
const PROFILE_COLUMNS =
  'id, buyer_type, buyer_name, buyer_tax_id, branch_type, branch_no, buyer_address, email, phone, updated_at';

/** สถานะที่ยังนับว่า "ขออยู่" (ขอซ้ำรายการเดิมไม่ได้) */
const ACTIVE = [
  'pending',
  'needs_changes',
  'approved',
  'generating',
  'emailed',
];

export type TaxRequestStatus =
  | 'pending'
  | 'needs_changes'
  | 'approved'
  | 'generating'
  | 'emailed'
  | 'rejected'
  | 'cancelled'
  | 'voided';

export interface TaxRequestRow {
  id: string;
  topup_id: string;
  amount_satang: number;
  buyer_type: 'person' | 'company';
  buyer_name: string;
  buyer_tax_id: string;
  branch_type: 'head' | 'branch';
  branch_no: string | null;
  buyer_address: string;
  email: string;
  phone: string | null;
  note: string | null;
  suggested_item: TaxItemCode;
  item: TaxItemCode | null;
  status: TaxRequestStatus;
  admin_note: string | null;
  invoice_id: string | null;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export const taxReview = z
  .object({
    decision: z.enum(['approve', 'changes', 'reject']),
    item: z.enum(TAX_ITEM_CODES).optional(),
    note: z
      .string()
      .trim()
      .max(500)
      .nullish()
      .transform((v) => (v ? v : null)),
  })
  .refine((v) => v.decision === 'approve' || !!v.note, {
    path: ['note'],
    message: 'กรุณาระบุเหตุผลให้ลูกค้า',
  });

/** ยกเลิกใบกำกับที่ออกแล้ว: ต้องมีเหตุผล (เก็บในใบ + ลูกค้าเห็นในหน้าคำขอ) */
export const taxVoid = z.object({
  reason: z.string().trim().min(3, 'กรุณาระบุเหตุผลการยกเลิก').max(500),
});

/** ค่าตั้งภาษี (คีย์ลับ อ่านตรงจากตาราง ไม่ผ่าน cache หน้าร้าน) */
async function taxSettings() {
  const { data } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', 'tax')
    .maybeSingle();
  const v = (data?.value ?? {}) as Record<string, unknown>;
  const sellerTaxId = String(v.seller_tax_id ?? '').replace(/\D/g, '');
  const sellerName = String(v.seller_name ?? '').trim();
  const sellerAddress = String(v.seller_address ?? '').trim();
  return {
    enabled:
      v.vat_registered === true &&
      isValidThaiTaxId(sellerTaxId) &&
      !!sellerName &&
      !!sellerAddress &&
      !sellerName.startsWith('[') &&
      !sellerAddress.startsWith('['),
    vatRate: Number(v.vat_rate ?? 7),
    minSatang: Number(v.min_topup_satang ?? 100_000),
    days: Number(v.request_days ?? 30),
  };
}

/**
 * แนะนำชื่อรายการ: ดูว่าเงินเติมรอบนี้ถูกใช้ซื้ออะไร (ซื้อด้วยกระเป๋าเงินหลังเติม 60 วัน)
 * หมวดที่ยอดซื้อมากที่สุดชนะ (categories.invoice_item หรือเดาจากชนิดสินค้า) · ยังไม่ได้ใช้ = บริการดิจิทัลอื่น ๆ
 */
async function suggestItem(
  userId: string,
  since: string,
): Promise<TaxItemCode> {
  const until = new Date(Date.parse(since) + 60 * 86_400_000).toISOString();
  const { data: tx } = await db()
    .from('wallet_transactions')
    .select('ref_id')
    .eq('user_id', userId)
    .eq('reason', 'purchase')
    .gte('created_at', since)
    .lte('created_at', until)
    .limit(50);
  const orderIds = (tx ?? [])
    .map((t) => (t as { ref_id: string | null }).ref_id)
    .filter((x): x is string => !!x);
  if (!orderIds.length) return 'digital_services';

  const { data: items } = await db()
    .from('order_items')
    .select('variant_id, quantity, unit_price_satang')
    .in('order_id', orderIds);
  const lines = (items ?? []) as {
    variant_id: string;
    quantity: number;
    unit_price_satang: number;
  }[];
  if (!lines.length) return 'digital_services';
  const { data: variants } = await db()
    .from('product_variants')
    .select('id, product_id')
    .in('id', [...new Set(lines.map((l) => l.variant_id))]);
  const productOf = new Map(
    ((variants ?? []) as { id: string; product_id: string }[]).map((v) => [
      v.id,
      v.product_id,
    ]),
  );
  const { data: products } = await db()
    .from('products')
    .select('id, kind, category_id')
    .in('id', [...new Set(productOf.values())]);
  const prows = (products ?? []) as {
    id: string;
    kind: string;
    category_id: string;
  }[];
  const { data: cats } = await db()
    .from('categories')
    .select('id, invoice_item')
    .in('id', [...new Set(prows.map((p) => p.category_id))]);
  const catItem = new Map(
    ((cats ?? []) as { id: string; invoice_item: string | null }[]).map((c) => [
      c.id,
      c.invoice_item,
    ]),
  );
  const productItem = new Map(
    prows.map((p) => [
      p.id,
      itemForCategory(catItem.get(p.category_id) ?? null, p.kind),
    ]),
  );

  const spend = new Map<TaxItemCode, number>();
  for (const l of lines) {
    const code =
      productItem.get(productOf.get(l.variant_id) ?? '') ?? 'digital_services';
    spend.set(code, (spend.get(code) ?? 0) + l.unit_price_satang * l.quantity);
  }
  return [...spend.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

async function ownRequest(userId: string, id: string) {
  const row = unwrap(
    await db()
      .from('tax_requests')
      .select(REQUEST_COLUMNS)
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle(),
    'คำขอใบกำกับภาษี',
  ) as unknown as TaxRequestRow;
  return row;
}

export const taxService = {
  /* ------------------------------ ลูกค้า */

  /** รายการเติมเงินที่ขอใบกำกับได้ (อนุมัติแล้ว · ยอดถึงขั้นต่ำ · ยังอยู่ในระยะเวลาขอ) + สถานะคำขอล่าสุด */
  async eligible(actor: Actor | null) {
    const a = requireActor(actor);
    const s = await taxSettings();
    const since = new Date(Date.now() - s.days * 86_400_000).toISOString();
    const [topups, requests] = await Promise.all([
      db()
        .from('wallet_topups')
        .select('id, amount_satang, created_at, reviewed_at')
        .eq('user_id', a.userId)
        .eq('status', 'approved')
        .gte('amount_satang', s.minSatang)
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(50),
      db()
        .from('tax_requests')
        .select('topup_id, status')
        .eq('user_id', a.userId)
        .in('status', ACTIVE),
    ]);
    const taken = new Map(
      ((requests.data ?? []) as { topup_id: string; status: string }[]).map(
        (r) => [r.topup_id, r.status],
      ),
    );
    return {
      enabled: s.enabled,
      vat_rate: s.vatRate,
      min_topup_satang: s.minSatang,
      request_days: s.days,
      topups: (
        (topups.data ?? []) as {
          id: string;
          amount_satang: number;
          created_at: string;
          reviewed_at: string | null;
        }[]
      ).map((t) => ({ ...t, request_status: taken.get(t.id) ?? null })),
    };
  },

  /** ส่งคำขอ: ตรวจสิทธิ์รายการเติมเงิน + กันขอซ้ำ (ดัชนี tax_requests_topup_once) */
  async create(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const limit = await rateLimit('claim', `tax:${a.userId}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const { save_profile, ...data } = taxRequestInput.parse(input);
    const s = await taxSettings();
    if (!s.enabled)
      throw errors.unprocessable(
        'invoice_disabled',
        'ร้านยังไม่เปิดให้ขอใบกำกับภาษีออนไลน์ กรุณาติดต่อร้าน',
      );

    const { data: topup } = await db()
      .from('wallet_topups')
      .select('id, user_id, amount_satang, status, created_at, reviewed_at')
      .eq('id', data.topup_id)
      .maybeSingle();
    const t = topup as {
      user_id: string;
      amount_satang: number;
      status: string;
      created_at: string;
      reviewed_at: string | null;
    } | null;
    // ของคนอื่น = ไม่พบ (ไม่บอกว่ามีอยู่จริง กัน IDOR)
    if (!t || t.user_id !== a.userId) throw errors.notFound('รายการเติมเงิน');
    if (t.status !== 'approved')
      throw errors.unprocessable(
        'tax_topup_invalid',
        'รายการเติมเงินนี้ยังไม่ผ่านการอนุมัติ',
      );
    if (t.amount_satang < s.minSatang)
      throw errors.unprocessable(
        'tax_amount_too_low',
        `ขอใบกำกับภาษีได้เมื่อเติมเงินตั้งแต่ ${s.minSatang / 100} บาทต่อรายการ`,
      );
    if (Date.parse(t.created_at) < Date.now() - s.days * 86_400_000)
      throw errors.unprocessable(
        'invoice_window_closed',
        'เลยระยะเวลาขอใบกำกับภาษีแล้ว กรุณาติดต่อร้าน',
      );

    const suggested = await suggestItem(
      a.userId,
      t.reviewed_at ?? t.created_at,
    );
    const { data: row, error } = await db()
      .from('tax_requests')
      .insert({
        ...data,
        user_id: a.userId,
        amount_satang: t.amount_satang,
        suggested_item: suggested,
      })
      .select(REQUEST_COLUMNS)
      .single();
    if (error) {
      if (error.code === '23505' || /duplicate|unique/i.test(error.message))
        throw errors.conflict(
          'tax_request_exists',
          'รายการเติมเงินนี้ขอใบกำกับภาษีไปแล้ว',
        );
      throw fromDbError(error) ?? error;
    }
    if (save_profile) await this.saveProfile(a, data).catch(() => null); // บันทึกไม่ได้ไม่ขวางคำขอ

    const invoiceId = unwrap(
      await db().rpc('issue_tax_request', {
        p_request: row.id,
        p_item_label: taxItemLabel(suggested),
      }),
    ) as string;
    const issued = await ownRequest(a.userId, row.id);
    const pdfResult = await deliverTaxInvoice(row.id);
    if (pdfResult === 'failed')
      logger.error('tax.auto_pdf_pending', { requestId: row.id, invoiceId });
    return issued;
  },

  /** คำขอของฉัน (ใหม่สุดก่อน) + เลขที่ใบกำกับเมื่อออกแล้ว */
  async mine(actor: Actor | null) {
    const a = requireActor(actor);
    const rows = unwrap(
      await db()
        .from('tax_requests')
        .select(REQUEST_COLUMNS)
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false })
        .limit(50),
    ) as unknown as TaxRequestRow[];
    const ids = rows.map((r) => r.invoice_id).filter((x): x is string => !!x);
    const { data: invs } = ids.length
      ? await db().from('tax_invoices').select('id, invoice_no').in('id', ids)
      : { data: [] };
    const no = new Map(
      ((invs ?? []) as { id: string; invoice_no: string }[]).map((i) => [
        i.id,
        i.invoice_no,
      ]),
    );
    return rows.map((r) => ({
      ...r,
      invoice_no: r.invoice_id ? (no.get(r.invoice_id) ?? null) : null,
    }));
  },

  /** แก้ข้อมูลตามที่แอดมินขอ (needs_changes) หรือก่อนตรวจ (pending) → กลับเป็นรอตรวจสอบ */
  async update(actor: Actor | null, id: string, input: unknown) {
    const a = requireActor(actor);
    const current = await ownRequest(a.userId, id);
    if (!['pending', 'needs_changes'].includes(current.status))
      throw errors.conflict('tax_request_locked', 'คำขอนี้แก้ไขไม่ได้แล้ว');
    const {
      save_profile,
      topup_id: _t,
      ...data
    } = taxRequestInput.parse({
      ...(input as object),
      topup_id: current.topup_id,
    });
    const row = unwrap(
      await db()
        .from('tax_requests')
        .update({
          ...data,
          status: 'pending',
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .in('status', ['pending', 'needs_changes'])
        .select(REQUEST_COLUMNS)
        .single(),
    );
    if (save_profile) await this.saveProfile(a, data).catch(() => null);
    return row as unknown as TaxRequestRow;
  },

  /** ยกเลิกเอง (ก่อนอนุมัติเท่านั้น) → ขอใหม่จากรายการเดิมได้ */
  async cancel(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    const current = await ownRequest(a.userId, id);
    if (!['pending', 'needs_changes'].includes(current.status))
      throw errors.conflict('tax_request_locked', 'คำขอนี้ยกเลิกไม่ได้แล้ว');
    await db()
      .from('tax_requests')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', id);
    return { ok: true };
  },

  /** เอกสารใบกำกับ (ใช้หน้าแสดง/พิมพ์ PDF) — เจ้าของหรือทีมงานที่มีสิทธิ์การเงินเท่านั้น */
  async invoice(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    const { data } = await db()
      .from('tax_invoices')
      .select('user_id')
      .eq('id', id)
      .is('voided_at', null)
      .maybeSingle();
    const owner = (data as { user_id: string | null } | null)?.user_id;
    if (!owner || (owner !== a.userId && !a.permissions.has('payments.manage')))
      throw errors.notFound('ใบกำกับภาษี');
    return invoiceRepository.byId(id);
  },

  /** ลิงก์ดาวน์โหลด PDF ต้นฉบับ (signed URL อายุ 5 นาที) — เจ้าของหรือทีมงานสิทธิ์การเงิน · ใบที่ยกเลิกแล้ว = ไม่พบ */
  async pdf(actor: Actor | null, id: string) {
    await this.invoice(actor, id); // ตรวจสิทธิ์แบบเดียวกับหน้าเอกสาร (คนอื่น = 404)
    return signedInvoicePdf(id);
  },

  /** ส่งใบกำกับ PDF ไปยังอีเมลที่ลูกค้าระบุไว้เมื่อยื่นคำขอ */
  async sendEmail(actor: Actor | null, id: string) {
    const inv = await this.invoice(actor, id);
    const { bytes } = await ensureInvoicePdf(id);
    const sent = await sendTaxInvoiceEmail(
      inv,
      bytes,
      `tax-invoice/manual/${id}/${crypto.randomUUID()}`,
    );
    if (!sent)
      throw errors.unprocessable(
        'email_not_configured',
        'ร้านยังไม่ได้ตั้งค่าระบบอีเมล กรุณาดาวน์โหลด PDF จากเว็บไซต์',
      );
    await invoiceRepository.markEmailed(id);
    if (inv.request_id)
      await db()
        .from('tax_requests')
        .update({ status: 'emailed', updated_at: new Date().toISOString() })
        .eq('id', inv.request_id)
        .in('status', ['approved', 'emailed']);
    return { ok: true, email: inv.email };
  },

  /* ------------------------------ ข้อมูลภาษีที่บันทึกไว้ */
  async profiles(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('tax_profiles')
        .select(PROFILE_COLUMNS)
        .eq('user_id', a.userId)
        .order('updated_at', { ascending: false })
        .limit(10),
    ) as unknown as (z.output<typeof taxProfileInput> & {
      id: string;
      updated_at: string;
    })[];
  },

  /** บันทึกข้อมูลภาษี: เลขผู้เสียภาษี + สาขาเดิม = อัปเดตชุดเดิม (ไม่ซ้ำ) · สูงสุด 10 ชุด */
  async saveProfile(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const data = taxProfileInput.parse(input);
    const { data: existing } = await db()
      .from('tax_profiles')
      .select('id, branch_no')
      .eq('user_id', a.userId)
      .eq('buyer_tax_id', data.buyer_tax_id);
    const same = (
      (existing ?? []) as { id: string; branch_no: string | null }[]
    ).find((p) => (p.branch_no ?? null) === (data.branch_no ?? null));
    const now = new Date().toISOString();
    if (same) {
      return unwrap(
        await db()
          .from('tax_profiles')
          .update({ ...data, updated_at: now })
          .eq('id', same.id)
          .select(PROFILE_COLUMNS)
          .single(),
      );
    }
    const { count } = await db()
      .from('tax_profiles')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', a.userId);
    if ((count ?? 0) >= 10)
      throw errors.unprocessable(
        'tax_profile_limit',
        'บันทึกข้อมูลภาษีได้สูงสุด 10 ชุด กรุณาลบชุดที่ไม่ใช้',
      );
    return unwrap(
      await db()
        .from('tax_profiles')
        .insert({ ...data, user_id: a.userId })
        .select(PROFILE_COLUMNS)
        .single(),
    );
  },

  async deleteProfile(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    await db()
      .from('tax_profiles')
      .delete()
      .eq('id', id)
      .eq('user_id', a.userId); // ลบได้เฉพาะของตัวเอง
    return { ok: true };
  },

  /* ------------------------------ หลังบ้าน (สิทธิ์ payments.manage) */

  /** คิวคำขอตามสถานะ + ชื่อรายการทั้ง 6 แบบให้เลือกตอนอนุมัติ */
  async queue(actor: Actor | null, status: string) {
    requirePermission(actor, 'payments.manage');
    const st = ACTIVE.concat(['rejected', 'cancelled', 'voided']).includes(status)
      ? status
      : 'pending';
    const rows = unwrap(
      await db()
        .from('tax_requests')
        .select(
          `${REQUEST_COLUMNS}, user:profiles!tax_requests_user_id_fkey(id, customer_code, display_name, email)`,
        )
        .eq('status', st)
        .order('created_at', { ascending: st === 'pending' })
        .limit(100),
    ) as unknown as (TaxRequestRow & {
      user: {
        id: string;
        customer_code: string;
        display_name: string | null;
        email: string | null;
      };
    })[];
    return { items: rows, item_names: TAX_ITEMS };
  },

  /** อนุมัติ (ออกเลขที่ + ส่งอีเมล) / ขอแก้ไข / ปฏิเสธ */
  async review(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'payments.manage');
    const data = taxReview.parse(input);
    if (data.decision === 'approve') {
      const { data: req } = await db()
        .from('tax_requests')
        .select('suggested_item')
        .eq('id', id)
        .maybeSingle();
      if (!req) throw errors.notFound('คำขอใบกำกับภาษี');
      const item =
        data.item ?? (req as { suggested_item: TaxItemCode }).suggested_item;
      const invoiceId = unwrap(
        await db().rpc('approve_tax_request', {
          p_request: id,
          p_actor: a.userId,
          p_item: item,
          p_item_label: taxItemLabel(item),
          p_note: data.note,
        }),
      ) as string;
      // สร้าง PDF + ส่งอีเมลทันที (ไม่สำเร็จไม่ขวางการอนุมัติ งานเบื้องหลังลองต่อให้)
      const res = await deliverTaxInvoice(id).catch(() => 'failed' as const);
      return {
        status: res === 'emailed' ? 'emailed' : 'approved',
        invoice_id: invoiceId,
      };
    }
    const next = data.decision === 'changes' ? 'needs_changes' : 'rejected';
    const { data: changed } = await db()
      .from('tax_requests')
      .update({
        status: next,
        admin_note: data.note,
        reviewed_by: a.userId,
        reviewed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('status', 'pending')
      .select('id');
    if (!changed?.length)
      throw errors.conflict('tax_request_not_pending', 'คำขอนี้ถูกตรวจไปแล้ว');
    return { status: next, invoice_id: null };
  },

  /**
   * ยกเลิกใบกำกับที่ออกแล้ว (ปุ่ม "ยกเลิกใบกำกับ" ที่ /admin/tax-requests)
   *   ใบเดิมไม่ลบ: เก็บเลขที่ + ผู้ยกเลิก + เหตุผล (DB void_tax_invoice) · ลูกค้าดูใบเดิมไม่ได้แล้ว
   *   คำขอ → voided · ลูกค้าขอใบใหม่จากรายการเติมเงินเดิมได้ (ได้เลขที่ใหม่)
   */
  async void(actor: Actor | null, id: string, input: unknown) {
    const a = requirePermission(actor, 'payments.manage');
    const { reason } = taxVoid.parse(input);
    const invoiceNo = unwrap(
      await db().rpc('void_tax_invoice', {
        p_request: id,
        p_actor: a.userId,
        p_reason: reason,
      }),
    ) as string;
    // แจ้งลูกค้าทางอีเมล (ไม่สำเร็จ/ยังไม่ตั้งค่าอีเมล = ไม่กระทบการยกเลิก ลูกค้ายังเห็นในหน้าคำขอ)
    let emailed = false;
    try {
      const { data: req } = await db()
        .from('tax_requests')
        .select('email, buyer_name, amount_satang, invoice_id')
        .eq('id', id)
        .maybeSingle();
      const r = req as { email: string; buyer_name: string; amount_satang: number; invoice_id: string } | null;
      if (r)
        emailed = await sendTaxInvoiceVoidedEmail({
          invoiceId: r.invoice_id,
          invoiceNo,
          to: r.email,
          buyerName: r.buyer_name,
          amountSatang: r.amount_satang,
          reason,
        });
    } catch (err) {
      logger.error('tax.void_email_failed', { requestId: id, err });
    }
    return { status: 'voided' as const, invoice_no: invoiceNo, emailed };
  },

  /** ส่งอีเมลใบกำกับซ้ำพร้อมแนบ PDF (เช่น ตอนอนุมัติยังไม่ได้ตั้งค่าอีเมล / ลองอัตโนมัติครบ 3 ครั้งแล้ว) → นับครั้งใหม่ */
  async resend(actor: Actor | null, id: string) {
    requirePermission(actor, 'payments.manage');
    const { data } = await db()
      .from('tax_requests')
      .select('invoice_id')
      .eq('id', id)
      .maybeSingle();
    const invoiceId = (data as { invoice_id: string | null } | null)
      ?.invoice_id;
    if (!invoiceId) throw errors.notFound('ใบกำกับภาษีของคำขอนี้');
    const res = await deliverTaxInvoice(id, { manual: true });
    if (res === 'busy')
      throw errors.conflict('tax_invoice_busy', 'ระบบกำลังสร้าง/ส่งเอกสารนี้อยู่ ลองใหม่อีกครั้งในอีกสักครู่');
    if (res !== 'emailed')
      throw errors.unprocessable(
        'email_not_sent',
        res === 'no_email'
          ? 'ยังไม่ได้ตั้งค่าอีเมล (RESEND_API_KEY หรือ SMTP_*) · สร้างไฟล์ PDF ไว้แล้ว ลูกค้าดาวน์โหลดได้'
          : 'สร้าง/ส่งเอกสารไม่สำเร็จ ดูรายละเอียดใน log แล้วลองใหม่',
      );
    return { ok: true };
  },
};
