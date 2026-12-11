import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { errors, fromDbError, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { sendReceiptDocumentEmail } from '../../shared/mail/email.service';
import { z } from 'zod';

import { buildReceiptPdf, type ReceiptPdfInput } from './receipt-pdf';

export const RECEIPT_PDF_BUCKET = 'receipts';
const receiptSource = z.enum(['order', 'topup', 'gateway']);
type ReceiptSource = z.infer<typeof receiptSource>;

type ReceiptRow = {
  id: string;
  source: ReceiptSource;
  receipt_no: string;
  amount_satang: number;
  created_at: string;
  email: string;
  label: string;
};

type ReceiptDetails = ReceiptRow & { pdf: ReceiptPdfInput; user_id: string };

const receiptNo = (source: ReceiptSource, id: string) =>
  `${source === 'order' ? 'RCP' : 'WLT'}-${id.replace(/-/g, '').slice(0, 20).toUpperCase()}`;

function sellerDetails(value: unknown) {
  const tax = (value ?? {}) as Record<string, unknown>;
  const seller_name = String(tax.seller_name ?? '').trim();
  const seller_address = String(tax.seller_address ?? '').trim();
  if (
    !seller_name ||
    !seller_address ||
    seller_name.startsWith('[') ||
    seller_address.startsWith('[')
  )
    throw errors.unprocessable(
      'receipt_seller_incomplete',
      'ร้านยังตั้งค่าชื่อและที่อยู่ผู้ขายไม่ครบ กรุณาติดต่อร้าน',
    );
  return {
    seller_name,
    seller_tax_id: String(tax.seller_tax_id ?? '').replace(/\D/g, ''),
    seller_branch: String(tax.seller_branch ?? 'สำนักงานใหญ่').trim(),
    seller_address,
  };
}

async function getDetails(
  userId: string,
  sourceValue: string,
  id: string,
): Promise<ReceiptDetails> {
  const source = receiptSource.safeParse(sourceValue);
  if (!source.success) throw errors.notFound('ใบเสร็จ');
  const kind = source.data;

  if (kind === 'order') {
    const order = unwrap(
      await db()
        .from('orders')
        .select(
          'id, user_id, kind, order_no, email, amount_satang, subtotal_satang, discount_satang, paid_at, status, membership_plan:membership_plans(name), items:order_items(quantity, unit_price_satang, variant:product_variants(name, product:products(name)))',
        )
        .eq('id', id)
        .eq('user_id', userId)
        .maybeSingle(),
      'ใบเสร็จ',
    ) as unknown as {
      id: string;
      user_id: string;
      kind: string;
      order_no: string;
      email: string;
      amount_satang: number;
      subtotal_satang: number;
      discount_satang: number;
      paid_at: string | null;
      status: string;
      membership_plan: { name: string } | null;
      items: {
        quantity: number;
        unit_price_satang: number;
        variant: { name: string; product: { name: string } };
      }[];
    } | null;
    if (!order || !order.paid_at || !['paid', 'processing', 'delivered'].includes(order.status))
      throw errors.notFound('ใบเสร็จ');
    const { data: settings, error } = await db()
      .from('store_settings')
      .select('value')
      .eq('key', 'tax')
      .maybeSingle();
    if (error) throw fromDbError(error) ?? error;
    const lines =
      order.kind === 'membership'
        ? [
            {
              name: `สมาชิก ${order.membership_plan?.name ?? ''}`.trim(),
              quantity: 1,
              amount_satang: order.subtotal_satang,
            },
          ]
        : order.items.map((item) => ({
            name: `${item.variant.product.name} · ${item.variant.name}`,
            quantity: item.quantity,
            amount_satang: item.unit_price_satang * item.quantity,
          }));
    if (order.discount_satang > 0)
      lines.push({ name: 'ส่วนลด', quantity: 1, amount_satang: -order.discount_satang });
    return {
      id: order.id,
      source: kind,
      receipt_no: order.order_no,
      amount_satang: order.amount_satang,
      created_at: order.paid_at,
      email: order.email,
      label: `คำสั่งซื้อ ${order.order_no}`,
      user_id: userId,
      pdf: {
        receipt_no: order.order_no,
        issued_at: order.paid_at,
        buyer_name: '',
        buyer_email: order.email,
        seller: sellerDetails(settings?.value),
        lines,
        total_satang: order.amount_satang,
      },
    };
  }

  const table = kind === 'topup' ? 'wallet_topups' : 'wallet_gateway_topups';
  const fields =
    kind === 'topup'
      ? 'id, user_id, amount_satang, fee_satang, status, created_at, reviewed_at'
      : 'id, user_id, amount_satang, fee_satang, status, method, created_at, reviewed_at';
  const result = await db()
    .from(table)
    .select(fields)
    .eq('id', id)
    .eq('user_id', userId)
    .eq('status', 'approved')
    .maybeSingle();
  if (result.error) throw fromDbError(result.error) ?? result.error;
  const topup = result.data as {
    id: string;
    user_id: string;
    amount_satang: number;
    fee_satang: number;
    status: string;
    method?: string;
    created_at: string;
    reviewed_at: string | null;
  } | null;
  if (!topup) throw errors.notFound('ใบเสร็จ');
  const [profile, settings] = await Promise.all([
    db().from('profiles').select('display_name, email').eq('id', userId).maybeSingle(),
    db().from('store_settings').select('value').eq('key', 'tax').maybeSingle(),
  ]);
  if (profile.error) throw profile.error;
  if (settings.error) throw settings.error;
  const receipt_no = receiptNo(kind, topup.id);
  const credited = topup.amount_satang - topup.fee_satang;
  const lines = [{ name: 'เติมเงินเข้ากระเป๋า', quantity: 1, amount_satang: credited }];
  if (topup.fee_satang > 0)
    lines.push({ name: 'ค่าธรรมเนียม', quantity: 1, amount_satang: topup.fee_satang });
  const email = String(profile.data?.email ?? '');
  const created_at = topup.reviewed_at ?? topup.created_at;
  return {
    id: topup.id,
    source: kind,
    receipt_no,
    amount_satang: topup.amount_satang,
    created_at,
    email,
    label: kind === 'topup' ? 'เติมเงินด้วยสลิป' : `เติมเงิน ${topup.method ?? ''}`.trim(),
    user_id: userId,
    pdf: {
      receipt_no,
      issued_at: created_at,
      buyer_name: String(profile.data?.display_name ?? ''),
      buyer_email: email,
      seller: sellerDetails(settings.data?.value),
      lines,
      total_satang: topup.amount_satang,
    },
  };
}

async function ensurePdf(receipt: ReceiptDetails) {
  const path = `${receipt.user_id}/${receipt.source}/${receipt.id}.pdf`;
  const storage = db().storage.from(RECEIPT_PDF_BUCKET);
  const existing = await storage.download(path);
  if (!existing.error) {
    return {
      path,
      bytes: new Uint8Array(await existing.data.arrayBuffer()),
    };
  }
  const bytes = await buildReceiptPdf(receipt.pdf);
  const uploaded = await storage.upload(path, bytes, {
    contentType: 'application/pdf',
    upsert: true,
  });
  if (uploaded.error) throw new Error(`บันทึกใบเสร็จ PDF ไม่สำเร็จ: ${uploaded.error.message}`);
  return { path, bytes };
}

export const receiptService = {
  async mine(actor: Actor | null) {
    const a = requireActor(actor);
    const [orders, topups, gateways, profile] = await Promise.all([
      db()
        .from('orders')
        .select('id, order_no, amount_satang, paid_at, email')
        .eq('user_id', a.userId)
        .in('status', ['paid', 'processing', 'delivered'])
        .not('paid_at', 'is', null)
        .order('paid_at', { ascending: false })
        .limit(50),
      db()
        .from('wallet_topups')
        .select('id, amount_satang, reviewed_at, created_at')
        .eq('user_id', a.userId)
        .eq('status', 'approved')
        .order('reviewed_at', { ascending: false })
        .limit(50),
      db()
        .from('wallet_gateway_topups')
        .select('id, amount_satang, method, reviewed_at, created_at')
        .eq('user_id', a.userId)
        .eq('status', 'approved')
        .order('reviewed_at', { ascending: false })
        .limit(50),
      db().from('profiles').select('email').eq('id', a.userId).maybeSingle(),
    ]);
    const orderRows = unwrap(orders) as {
      id: string;
      order_no: string;
      amount_satang: number;
      paid_at: string;
      email: string;
    }[];
    const topupRows = unwrap(topups) as {
      id: string;
      amount_satang: number;
      reviewed_at: string | null;
      created_at: string;
    }[];
    const gatewayRows = unwrap(gateways) as {
      id: string;
      amount_satang: number;
      method: string;
      reviewed_at: string | null;
      created_at: string;
    }[];
    const walletEmail = String(unwrap(profile)?.email ?? '');
    return [
      ...orderRows.map(
        (row): ReceiptRow => ({
          id: row.id,
          source: 'order',
          receipt_no: row.order_no,
          amount_satang: row.amount_satang,
          created_at: row.paid_at,
          email: row.email,
          label: `คำสั่งซื้อ ${row.order_no}`,
        }),
      ),
      ...topupRows.map(
        (row): ReceiptRow => ({
          id: row.id,
          source: 'topup',
          receipt_no: receiptNo('topup', row.id),
          amount_satang: row.amount_satang,
          created_at: row.reviewed_at ?? row.created_at,
          email: walletEmail,
          label: 'เติมเงินด้วยสลิป',
        }),
      ),
      ...gatewayRows.map(
        (row): ReceiptRow => ({
          id: row.id,
          source: 'gateway',
          receipt_no: receiptNo('gateway', row.id),
          amount_satang: row.amount_satang,
          created_at: row.reviewed_at ?? row.created_at,
          email: walletEmail,
          label: `เติมเงิน ${row.method}`,
        }),
      ),
    ]
      .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))
      .slice(0, 100);
  },

  async pdf(actor: Actor | null, source: string, id: string) {
    const a = requireActor(actor);
    const receipt = await getDetails(a.userId, source, id);
    const { path } = await ensurePdf(receipt);
    const result = await db()
      .storage.from(RECEIPT_PDF_BUCKET)
      .createSignedUrl(path, 300, { download: `${receipt.receipt_no}.pdf` });
    if (result.error) throw result.error;
    return { url: result.data.signedUrl, filename: `${receipt.receipt_no}.pdf`, expires_in: 300 };
  },

  async email(actor: Actor | null, source: string, id: string) {
    const a = requireActor(actor);
    const receipt = await getDetails(a.userId, source, id);
    if (!receipt.email) throw errors.unprocessable('receipt_email_missing', 'ไม่พบอีเมลสำหรับส่งใบเสร็จ');
    const { bytes } = await ensurePdf(receipt);
    const sent = await sendReceiptDocumentEmail({
      to: receipt.email,
      receiptNo: receipt.receipt_no,
      receiptId: `${receipt.source}/${receipt.id}/${crypto.randomUUID()}`,
      amountSatang: receipt.amount_satang,
      pdf: bytes,
    });
    if (!sent)
      throw errors.unprocessable('email_not_configured', 'ร้านยังไม่ได้ตั้งค่าระบบอีเมล กรุณาดาวน์โหลด PDF จากเว็บไซต์');
    return { ok: true, email: receipt.email };
  },
};
