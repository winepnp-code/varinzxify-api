import { PUBLIC_CACHE, routes } from '../../common/router/router';

import { productService } from './product.service';

const r = routes();

r.get('/storefront/home', () => productService.homeShelves(), {
  cache: PUBLIC_CACHE(60),
});
r.get('/products', (c) => productService.list(c.query), {
  paged: true,
  cache: PUBLIC_CACHE(60),
});
r.post(
  '/products',
  async (c) => productService.upsert(await c.actor(), await c.body()),
  { status: 201 },
);
r.get('/products/:slug', (c) => productService.getBySlug(c.param('slug')), {
  cache: PUBLIC_CACHE(60),
});

export const productController = r.list;
