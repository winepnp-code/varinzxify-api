import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import type { TaxInvoice } from './types/invoice.type';

const COLUMNS =
  'id, invoice_no, order_id, topup_id, request_id, buyer_type, buyer_phone, buyer_name, buyer_tax_id, buyer_branch, buyer_address, email, seller, lines, subtotal_satang, vat_rate, vat_satang, total_satang, issued_at, emailed_at';

export const invoiceRepository = {
  async issue(
    userId: string,
    input: {
      order_id: string;
      buyer_name: string;
      buyer_tax_id: string;
      buyer_branch: string;
      buyer_address: string;
      email: string;
    },
  ) {
    return unwrap(
      await db().rpc('issue_tax_invoice', {
        p_order: input.order_id,
        p_user: userId,
        p_buyer_name: input.buyer_name,
        p_buyer_tax_id: input.buyer_tax_id,
        p_buyer_branch: input.buyer_branch,
        p_buyer_address: input.buyer_address,
        p_email: input.email,
      }),
    ) as string;
  },
  async byId(id: string) {
    return unwrap(
      await db()
        .from('tax_invoices')
        .select(COLUMNS)
        .eq('id', id)
        .is('voided_at', null)
        .single(),
      'ใบกำกับภาษี',
    ) as unknown as TaxInvoice & { user_id?: string };
  },
  async listForUser(userId: string) {
    return unwrap(
      await db()
        .from('tax_invoices')
        .select(COLUMNS)
        .eq('user_id', userId)
        .is('voided_at', null)
        .order('issued_at', { ascending: false })
        .limit(50),
    ) as unknown as TaxInvoice[];
  },
  async markEmailed(id: string) {
    await db()
      .from('tax_invoices')
      .update({ emailed_at: new Date().toISOString() })
      .eq('id', id);
  },
};
