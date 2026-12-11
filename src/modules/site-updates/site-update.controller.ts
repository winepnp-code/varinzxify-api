import { limitParam, routes } from '../../common/router/router';

import { siteUpdateService } from './site-update.service';

const r = routes();

r.get(
  '/storefront/updates',
  async (c) =>
    siteUpdateService.list(await c.actor(), limitParam(c.query.limit, 30)),
  { rate: 'api' },
);
r.post(
  '/storefront/updates/read-all',
  async (c) => siteUpdateService.markAllRead(await c.actor()),
  { rate: 'write' },
);
r.post(
  '/storefront/updates/:id/read',
  async (c) => siteUpdateService.markRead(await c.actor(), c.param('id')),
  { rate: 'write' },
);

export const siteUpdateController = r.list;
