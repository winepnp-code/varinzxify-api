import { PUBLIC_CACHE, routes } from '../../common/router/router';

import { categoryService } from './category.service';

const r = routes('/categories');

r.get('', () => categoryService.list(), { cache: PUBLIC_CACHE(300) });
r.post(
  '',
  async (c) => categoryService.upsert(await c.actor(), await c.body()),
  { status: 201 },
);

export const categoryController = r.list;
