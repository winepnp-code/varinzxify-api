import { routes } from '../../common/router/router';

import { assertFeature } from '../settings/feature-gate';

import { walletGatewayService } from './wallet-gateway.service';
import { walletService } from './wallet.service';

/** กระเป๋าเงินของผู้ใช้ที่เข้าระบบ */
const r = routes('/wallet');

r.get('', async (c) => walletService.mine(await c.actor()));
r.get('/topups/methods', async (c) => {
  await assertFeature('wallet');
  return walletGatewayService.methods(await c.actor());
});
r.post(
  '/topups/online',
  async (c) => {
    await assertFeature('wallet');
    return walletGatewayService.start(await c.actor(), await c.body());
  },
  { status: 201, rate: 'checkout' },
);
r.post(
  '/topups/online/:id/status',
  async (c) => walletGatewayService.status(await c.actor(), c.param('id')),
  { rate: 'write' },
);
r.post(
  '/topups/upload',
  async (c) => {
    await assertFeature('wallet');
    return walletService.createTopupUpload(
      await c.actor(),
      String((await c.body<{ content_type?: unknown }>()).content_type ?? ''),
    );
  },
  { status: 201, rate: 'write' },
);
r.post(
  '/topups',
  async (c) => {
    await assertFeature('wallet');
    return walletService.submitTopup(await c.actor(), await c.body());
  },
  { status: 201, rate: 'write' },
);

export const walletController = r.list;
