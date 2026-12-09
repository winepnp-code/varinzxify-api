import { routes } from '../../common/router/router';

import { assertFeature } from '../settings/feature-gate';

import { orderService } from './order.service';

/** Orders (checkout and lookup are rate-limited inside the service) */

const r = routes('/orders');

r.post(
  '',
  async (c) =>
    orderService.checkout(
      await c.actor(),
      await c.requireCartOwner(),
      await c.body(),
      c.ip,
    ),
  { status: 201 },
);
r.get('', async (c) => orderService.listMine(await c.actor(), c.query), {
  paged: true,
});
r.post('/lookup', async (c) => {
  await assertFeature('order_lookup');
  return orderService.lookup(await c.body(), c.ip);
});
r.get('/:id', async (c) =>
  orderService.getForActor(await c.actor(), c.param('id')),
);
r.get('/:id/payment-status', (c) => orderService.paymentStatus(c.param('id')));

export const orderController = r.list;
