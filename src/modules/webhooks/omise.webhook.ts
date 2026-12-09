import { errorResponse, json } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { requireEnv } from '../../config/env.validation';
import { verifyOmiseSignature } from '../../shared/payments';
import { getOmise } from '../../shared/payments/services/omise.service';
import { afterOrderPaid } from '../orders/order.fulfillment';
import { paymentRepository } from '../payments/payment.repository';
import { reconcileWalletCharge } from '../wallet/wallet-gateway.service';

interface OmiseEvent {
  object: 'event';
  id: string;
  key: string;
  data: { object: string; id: string };
}

/**
 * POST /api/webhooks/omise
 * 1) ตรวจลายเซ็น HMAC + เวลา (กัน replay)  2) กัน event ซ้ำด้วย payment_events
 * 3) ไม่เชื่อ payload: ดึงชาร์จจาก Omise API ซ้ำ  4) ยืนยันยอดและเปลี่ยนสถานะใน transaction เดียว
 */
export async function handleOmiseWebhook(request: Request): Promise<Response> {
  let recordedEventId: string | null = null;
  try {
    const raw = await request.text();
    const valid = verifyOmiseSignature({
      rawBody: raw,
      signatureHeader: request.headers.get('omise-signature'),
      timestampHeader: request.headers.get('omise-signature-timestamp'),
      secretBase64: requireEnv('OMISE_WEBHOOK_SECRET'),
    });
    if (!valid) {
      logger.warn('omise.bad_signature');
      return json(null, { status: 400 });
    }

    const event = JSON.parse(raw) as OmiseEvent;
    if (event.data?.object !== 'charge' || !event.key.startsWith('charge.'))
      return json({ ignored: true });

    const payment = await paymentRepository.byChargeId(event.data.id);
    if (!payment) {
      const charge = await getOmise().retrieveCharge(event.data.id);
      if (charge.id === event.data.id && (await reconcileWalletCharge(charge)))
        return json({ ok: true });
      logger.warn('omise.unknown_charge', { charge: event.data.id });
      return json({ ignored: true });
    }
    if (
      !(await paymentRepository.recordEvent(
        event.id,
        'omise',
        event.key,
        payment.id,
      ))
    ) {
      return json({ duplicate: true });
    }
    recordedEventId = event.id;

    const charge = await getOmise().retrieveCharge(event.data.id);
    if (
      charge.metadata.order_id !== payment.order_id ||
      charge.currency.toUpperCase() !== 'THB'
    ) {
      logger.error('omise.mismatch', {
        charge: charge.id,
        payment: payment.id,
      });
      return json({ ignored: true });
    }

    if (charge.status === 'successful' && charge.paid) {
      const changed = await paymentRepository.markPaid(
        payment.order_id,
        payment.id,
        charge.amount,
      );
      if (changed) await afterOrderPaid(payment.order_id);
      logger.info('omise.paid', { order: payment.order_id, changed });
    } else if (charge.status === 'failed' || charge.status === 'expired') {
      await paymentRepository.setStatus(payment.id, charge.status);
      await paymentRepository.releaseOrder(
        payment.order_id,
        charge.status === 'failed' ? 'failed' : 'expired',
      );
      logger.info('omise.released', {
        order: payment.order_id,
        status: charge.status,
      });
    }
    return json({ ok: true });
  } catch (err) {
    // ประมวลผลไม่สำเร็จ: ลบบันทึก event เพื่อให้ Omise ส่งซ้ำแล้วประมวลผลใหม่ได้ (mark_order_paid ทำซ้ำได้อย่างปลอดภัย)
    if (recordedEventId)
      await paymentRepository
        .forgetEvent(recordedEventId)
        .catch(() => undefined);
    return errorResponse(err);
  }
}
