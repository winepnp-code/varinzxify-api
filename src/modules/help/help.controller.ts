import { routes } from '../../common/router/router';

import { helpService } from './help.service';

// เส้นทางศูนย์คู่มือ → README.md ในโฟลเดอร์นี้
const r = routes();

// อ่านบทความที่เผยแพร่ (?audience=customer|admin) ← หน้า /help และ /admin/help
r.get(
  '/help/articles',
  async (c) => helpService.listPublished(await c.actor(), c.query.audience),
  { rate: 'api' },
);

// หลังบ้าน: จัดการบทความ (สิทธิ์ content.manage) ← หน้า /admin/help/articles
r.get('/admin/help/articles', async (c) =>
  helpService.listAll(await c.actor()),
);
r.get('/admin/help/articles/:id', async (c) =>
  helpService.get(await c.actor(), c.param('id')),
);
r.post(
  '/admin/help/articles',
  async (c) => helpService.create(await c.actor(), await c.body()),
  { status: 201, rate: 'write' },
);
r.put(
  '/admin/help/articles/:id',
  async (c) =>
    helpService.update(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.delete(
  '/admin/help/articles/:id',
  async (c) => helpService.remove(await c.actor(), c.param('id')),
  { rate: 'write' },
);

export const helpController = r.list;
