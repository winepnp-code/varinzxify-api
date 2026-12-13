import { routes } from '../../common/router/router';
import { requirePermission } from '../../common/guards/actor.guard';
import { discordGifts, syncDiscordGiftCatalog } from './discord-gifts';

const r = routes();
r.get('/discord-gifts', () => discordGifts.list(), { rate: 'api' });
r.post('/discord-gifts/orders', async (c) => discordGifts.buy(await c.actor(), await c.body()), { rate: 'checkout', status: 201 });
r.get('/discord-gifts/orders/:id', async (c) => discordGifts.order(await c.actor(), c.param('id')));
r.get('/admin/discord-gifts', async (c) => discordGifts.admin(await c.actor(), c.query.q));
r.put('/admin/discord-gifts/products', async (c) => discordGifts.save(await c.actor(), await c.body()), { rate: 'write' });
r.post('/admin/discord-gifts/orders/:id/recheck', async (c) => discordGifts.recheck(await c.actor(), c.param('id')), { rate: 'write' });
r.post('/admin/discord-gifts/sync', async (c) => {
  requirePermission(await c.actor(), 'settings.manage');
  return { updated: await syncDiscordGiftCatalog() };
}, { rate: 'write' });

export const discordGiftsController = r.list;
