import { errors } from '../../common/http/http';
import { routes } from '../../common/router/router';

import { cartService } from './cart.service';

/** Cart: the signed-in user, or anonymous via X-Cart-Token */
const r = routes('/cart');

r.get('', async (c) => cartService.get(await c.cartOwner()));
r.post(
  '',
  async (c) => cartService.add(await c.requireCartOwner(), await c.body()),
  { status: 201, rate: 'write' },
);
r.patch(
  '',
  async (c) => cartService.update(await c.requireCartOwner(), await c.body()),
  { rate: 'write' },
);
/** After sign-in: move the anonymous cart (X-Cart-Token) into the user's cart */
r.post('/merge', async (c) => {
  const actor = await c.actor();
  if (!actor) throw errors.unauthorized();
  const token = c.cartToken();
  if (token) await cartService.merge(token, actor.userId);
  return { merged: Boolean(token) };
});

export const cartController = r.list;
