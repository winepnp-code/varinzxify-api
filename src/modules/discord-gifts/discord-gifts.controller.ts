import { requirePermission } from '../../common/guards/actor.guard';
import { routes } from '../../common/router/router';
import { discordGiftAdmin } from './discord-gift-admin';
import { listDiscordGifts, syncDiscordGiftCatalog } from './discord-gift-catalog';
import { discordGifts } from './discord-gifts';

const r = routes();
r.get('/discord-gifts', async (c) => listDiscordGifts(await c.actor(), c.query), { rate: 'api' });
r.post('/discord-gifts/orders', async (c) => discordGifts.buy(await c.actor(), await c.body()), { rate: 'checkout', status: 201 });
r.get('/discord-gifts/orders/:id', async (c) => discordGifts.order(await c.actor(), c.param('id')));
r.get('/admin/discord-gifts', async (c) => discordGiftAdmin.overview(await c.actor(), c.query));
r.put('/admin/discord-gifts/connection', async (c) => discordGiftAdmin.saveConnection(await c.actor(), await c.body()), { rate: 'write' });
r.put('/admin/discord-gifts/tiers', async (c) => discordGiftAdmin.saveTiers(await c.actor(), await c.body()), { rate: 'write' });
r.put('/admin/discord-gifts/products', async (c) => discordGiftAdmin.saveProduct(await c.actor(), await c.body()), { rate: 'write' });
r.post('/admin/discord-gifts/orders/:id/recheck', async (c) => discordGiftAdmin.recheck(await c.actor(), c.param('id')), { rate: 'write' });
r.post('/admin/discord-gifts/orders/:id/refund', async (c) => discordGiftAdmin.refund(await c.actor(), c.param('id')), { rate: 'write' });
r.post('/admin/discord-gifts/sync', async (c) => {
  requirePermission(await c.actor(), 'settings.manage');
  return { updated: await syncDiscordGiftCatalog() };
}, { rate: 'write' });

export const discordGiftsController = r.list;
