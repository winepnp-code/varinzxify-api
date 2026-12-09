import { routes } from '../../common/router/router';

import { paymentService } from './payment.service';

const r = routes('/payments');

r.post(
  '/slips/upload',
  async (c) => {
    const body = await c.body<{ payment_id?: string; content_type?: string }>();
    return paymentService.createSlipUpload(
      await c.actor(),
      String(body.payment_id ?? ''),
      String(body.content_type ?? ''),
    );
  },
  { status: 201, rate: 'slip' },
);
r.post(
  '/slips',
  async (c) => paymentService.submitSlip(await c.actor(), await c.body()),
  { status: 201, rate: 'slip' },
);

export const paymentController = r.list;
