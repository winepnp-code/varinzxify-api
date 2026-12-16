import { routes } from '../../common/router/router';

import { secretaryService } from './secretary-service';

const r = routes();
r.post('/secretary/storefront', async (c) =>
  secretaryService.storefront(await c.actor(), await c.body()), { rate: 'secretary' });
r.get('/secretary', () => secretaryService.customerSettings());
r.post(
  '/secretary/chat',
  async (c) => secretaryService.chat(await c.actor(), await c.body(), false),
  { rate: 'secretary' },
);
r.get('/admin/secretary', async (c) =>
  secretaryService.adminSettings(await c.actor()),
);
r.put(
  '/admin/secretary',
  async (c) => secretaryService.update(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/secretary/gemini/test',
  async (c) => secretaryService.testGemini(await c.actor()),
  { rate: 'secretary' },
);
r.post(
  '/admin/secretary/chat',
  async (c) => secretaryService.chat(await c.actor(), await c.body(), true),
  { rate: 'secretary' },
);
r.get('/admin/secretary/work', async (c) =>
  secretaryService.workPreview(await c.actor()),
);
r.post(
  '/admin/secretary/financial',
  async (c) =>
    secretaryService.financialPreview(await c.actor(), await c.body()),
  { rate: 'secretary' },
);

export const secretaryController = r.list;
