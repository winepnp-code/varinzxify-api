import { PUBLIC_CACHE, routes } from '../../common/router/router';

import { categoryService } from './category.service';

// เส้นทางหมวดหมู่ → README.md ในโฟลเดอร์นี้
const r = routes();

r.get('/categories', () => categoryService.list(), {
  cache: PUBLIC_CACHE(300),
});
r.post(
  '/categories',
  async (c) => categoryService.upsert(await c.actor(), await c.body()),
  { status: 201 },
);

// หลังบ้าน: ต้นไม้หมวดหมู่ ← หน้า /admin/categories (varinzxify-client/src/app/admin/categories)
r.get('/admin/categories', async (c) =>
  categoryService.adminList(await c.actor()),
);
r.post(
  '/admin/categories',
  async (c) => categoryService.create(await c.actor(), await c.body()),
  { status: 201, rate: 'write' },
);
r.post(
  '/admin/categories/reorder',
  async (c) => categoryService.reorder(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/categories/:id/move',
  async (c) =>
    categoryService.move(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.put(
  '/admin/categories/:id/flags',
  async (c) =>
    categoryService.setFlags(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);

export const categoryController = r.list;
