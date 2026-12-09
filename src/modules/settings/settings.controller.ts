import { PUBLIC_CACHE, routes } from '../../common/router/router';

import { settingsService } from './settings.service';

/** Public store settings and home sections (cached at the edge; admins' edits clear the Redis cache) */
const r = routes();

r.get(
  '/settings',
  async () => {
    const [settings, sections] = await Promise.all([
      settingsService.getPublic(),
      settingsService.getSections(),
    ]);
    return { settings, sections };
  },
  { cache: PUBLIC_CACHE(120) },
);
r.get('/storefront/settings', () => settingsService.getPublic(), {
  cache: PUBLIC_CACHE(60),
});
r.get('/storefront/sections', () => settingsService.getSections(), {
  cache: PUBLIC_CACHE(60),
});
r.get('/storefront/content', () => settingsService.getContent(), {
  cache: PUBLIC_CACHE(60),
});

r.get(
  '/storefront/activity',
  async (c) => settingsService.activity(Number(c.query.limit) || 20),
  { cache: PUBLIC_CACHE(15) },
);
r.get('/storefront/stats', () => settingsService.stats(), {
  cache: PUBLIC_CACHE(60),
});

export const settingsController = r.list;
