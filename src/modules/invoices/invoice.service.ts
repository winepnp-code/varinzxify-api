import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import { errors } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { sendTaxInvoiceEmail } from '../../shared/mail/email.service';

import { taxInvoiceRequest } from './dtos/invoice.dto';
import { invoiceRepository } from './invoice.repository';

export const invoiceService = {
  /** ลูกค้าขอใบกำกับภาษีเองจากคำสั่งซื้อที่ชำระแล้ว (รวมโอน+สลิปที่อนุมัติ) → ออกเลขที่ → ส่งอีเมลทันที */
  async request(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const limit = await rateLimit('claim', `invoice:${a.userId}`);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = taxInvoiceRequest.parse(input);
    const id = await invoiceRepository.issue(a.userId, data);
    const invoice = await invoiceRepository.byId(id);
    if (!invoice.emailed_at) {
      try {
        await sendTaxInvoiceEmail(invoice);
        await invoiceRepository.markEmailed(id);
      } catch (err) {
        logger.error('invoice.email_failed', { id, err }); // ออกใบแล้ว ส่งซ้ำได้จาก resend()
      }
    }
    return { id, invoice_no: invoice.invoice_no, email: invoice.email };
  },

  async resend(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    const invoice = await invoiceRepository.byId(id);
    const mine = (await invoiceRepository.listForUser(a.userId)).some(
      (i) => i.id === id,
    );
    if (!mine && !a.permissions.has('payments.manage'))
      throw errors.notFound('ใบกำกับภาษี');
    await sendTaxInvoiceEmail(invoice);
    await invoiceRepository.markEmailed(id);
    return { ok: true };
  },

  listMine: (actor: Actor | null) =>
    invoiceRepository.listForUser(requireActor(actor).userId),
};
