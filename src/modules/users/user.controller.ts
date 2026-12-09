import { errors } from '../../common/http/http';
import { routes } from '../../common/router/router';
import type { MeView } from '../../shared/validators/access';
import { couponService } from '../coupons';
import { notificationService } from '../notifications';
import { reviewService } from '../reviews';
import { subscriptionService } from '../subscriptions';

import { userService } from './user.service';

/** The signed-in user's own data */
const r = routes('/me');

/** Who am I: roles and effective permissions (web uses this to show menus and guard pages) */
r.get('', async (c): Promise<MeView> => {
  const actor = await c.actor();
  if (!actor) throw errors.unauthorized();
  return {
    userId: actor.userId,
    email: actor.email,
    roles: actor.roles,
    permissions: [...actor.permissions],
    mfaRequired: actor.mfaRequired,
  };
});

r.get('/profile', async (c) => userService.me(await c.actor()));
r.patch(
  '/profile',
  async (c) => userService.updateMe(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.get('/coupons', async (c) => couponService.mine(await c.actor()));
r.get('/subscriptions', async (c) =>
  subscriptionService.listMine(await c.actor()),
);
r.get('/favorites', async (c) => userService.favorites(await c.actor()));
r.get('/reviews', async (c) => reviewService.listMine(await c.actor()));
r.get('/notifications', async (c) =>
  notificationService.listMine(await c.actor()),
);
r.post('/notifications/read-all', async (c) => {
  await notificationService.markAllRead(await c.actor());
  return null;
});

export const userController = r.list;
