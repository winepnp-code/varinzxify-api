import { limitParam, PUBLIC_CACHE, routes } from '../../common/router/router';

import { assertFeature, featureOn } from '../settings/feature-gate';

import { reviewService } from './review.service';

const r = routes('/reviews');

r.get(
  '',
  async (c) =>
    (await featureOn('reviews'))
      ? reviewService.listPublished(
          c.query.product_id || undefined,
          limitParam(c.query.limit, 12),
        )
      : [],
  { cache: PUBLIC_CACHE(120) },
);
r.post(
  '',
  async (c) => {
    await assertFeature('reviews');
    return reviewService.submit(await c.actor(), await c.body());
  },
  {
    status: 201,
    rate: 'write',
  },
);

export const reviewController = r.list;
