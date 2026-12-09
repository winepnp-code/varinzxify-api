import { routes } from '../../common/router/router';

import { assertFeature, assertOrdersOpen } from '../settings/feature-gate';

import { membershipService } from './membership.service';

const r = routes('/memberships');

r.get('/current', async (c) => membershipService.current(await c.actor()));
r.post(
  '',
  async (c) => {
    await assertFeature('membership');
    await assertOrdersOpen();
    return membershipService.purchase(await c.actor(), await c.body());
  },
  { status: 201, rate: 'checkout' },
);

export const membershipController = r.list;
