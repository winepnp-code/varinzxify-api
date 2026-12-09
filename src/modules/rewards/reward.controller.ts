import { limitParam, routes } from '../../common/router/router';

import { assertFeature } from '../settings/feature-gate';

import { rewardService } from './reward.service';

const r = routes('/rewards');

r.get('/card', async (c) => rewardService.card(await c.actor()));
r.get('/history', async (c) =>
  rewardService.history(await c.actor(), limitParam(c.query.limit, 30)),
);
r.post(
  '/redeem',
  async (c) => {
    await assertFeature('rewards');
    return rewardService.redeem(await c.actor(), await c.body());
  },
  { status: 201, rate: 'write' },
);
r.get('/redemptions', async (c) => rewardService.redemptions(await c.actor()));

export const rewardController = r.list;
