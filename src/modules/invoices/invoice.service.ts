import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { errors } from '../../common/http/http';
import { sendTaxInvoiceEmail } from '../../shared/mail/email.service';

import { invoiceRepository } from './invoice.repository';

export const invoiceService = {
  // ขอใบแบบเดิม (ต่อคำสั่งซื้อ ออกทันที) ถูกแทนด้วย tax.service.ts (ขอจากการเติมเงิน + รออนุมัติ)
  async resend(actor: Actor | null, id: string) {
    const a = requireActor(actor);
    const invoice = await invoiceRepository.byId(id);
    const mine = (await invoiceRepository.listForUser(a.userId)).some(
      (i) => i.id === id,
    );
    if (!mine && !a.permissions.has('payments.manage'))
      throw errors.notFound('ใบกำกับภาษี');
    // บันทึกเวลาส่งเฉพาะเมื่อส่งจริง (ยังไม่ตั้งค่าอีเมล = ไม่ได้ส่ง)
    if (await sendTaxInvoiceEmail(invoice))
      await invoiceRepository.markEmailed(id);
    return { ok: true };
  },

  listMine: (actor: Actor | null) =>
    invoiceRepository.listForUser(requireActor(actor).userId),
};
