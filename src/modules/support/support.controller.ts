import { routes } from '../../common/router/router';

import { assertFeature } from '../settings/feature-gate';

import { supportService } from './support.service';

/** Support tickets (rate-limited inside the service) */

const r = routes('/support');

r.get('/tickets', async (c) => supportService.listMine(await c.actor()));
r.post(
  '/tickets',
  async (c) => {
    await assertFeature('support');
    return supportService.create(await c.actor(), await c.body());
  },
  { status: 201 },
);

export const supportController = r.list;
