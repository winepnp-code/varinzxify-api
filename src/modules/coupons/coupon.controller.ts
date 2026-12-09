import { routes } from '../../common/router/router';

import { assertFeature } from '../settings/feature-gate';

import { couponService } from './coupon.service';

const r = routes('/coupons');

r.post(
  '/preview',
  async (c) => {
    await assertFeature('coupons');
    return couponService.preview(await c.actor(), await c.body());
  },
  { rate: 'coupon' },
);

export const couponController = r.list;
