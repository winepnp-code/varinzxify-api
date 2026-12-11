import { routes } from '../../common/router/router';

import { feelFreePaySettings } from './feelfreepay.config';
import { checkFeelFreePayAsAdmin } from './feelfreepay.service';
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

const admin = routes('/admin/payments/feelfreepay');
admin.get('', async (c) => feelFreePaySettings.status(await c.actor()));
admin.put(
  '',
  async (c) => feelFreePaySettings.save(await c.actor(), await c.body()),
  { rate: 'write' },
);
admin.post(
  '/:id/check',
  async (c) => checkFeelFreePayAsAdmin(await c.actor(), c.param('id')),
  { rate: 'write' },
);

export const paymentController = [...r.list, ...admin.list];
