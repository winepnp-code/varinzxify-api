import { routes } from '../../common/router/router';

import { assertFeature } from '../settings/feature-gate';
import { settingsService } from '../settings';
import { creditRules } from './credit-rules';

import { walletGatewayService } from './wallet-gateway.service';
import { walletGiftEnabled, walletService } from './wallet.service';

/** กระเป๋าเงินของผู้ใช้ที่เข้าระบบ */
const r = routes('/wallet');

r.get('', async (c) => walletService.mine(await c.actor()));
r.get('/topups/methods', async (c) => {
  await assertFeature('wallet');
  const methods = await walletGatewayService.methods(await c.actor());
  const rules = creditRules.parse((await settingsService.getPublic()).payment_info?.wallet_credit ?? {});
  return { ...methods, gift: await walletGiftEnabled(), rules };
});
r.post('/topups/quote', async (c) => {
  await assertFeature('wallet');
  return walletService.quote(await c.actor(), await c.body());
});
r.post('/topups/gift/preview', async (c) => {
  await assertFeature('wallet');
  return walletService.giftTopup(await c.actor(), await c.body(), false);
}, { rate: 'write' });
r.post(
  '/topups/gift',
  async (c) => {
    await assertFeature('wallet');
    return walletService.giftTopup(await c.actor(), await c.body(), true);
  },
  { status: 201, rate: 'write' },
);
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
