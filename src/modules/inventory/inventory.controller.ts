import { routes } from '../../common/router/router';

import { inventoryService } from './inventory.service';

const r = routes('/order-items');

/** Delivered account details: decrypted for the owner only, never cached */
r.get('/:id/delivery', async (c) =>
  inventoryService.reveal(await c.actor(), c.param('id')),
);

export const inventoryController = r.list;
