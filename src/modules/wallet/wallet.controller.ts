import { routes } from '../../common/router/router';
import { errors } from '../../common/http/http';

import { assertFeature } from '../settings/feature-gate';
import { settingsService } from '../settings';
import { creditRules, walletTopupQrOnly } from './credit-rules';

import { walletGatewayService } from './wallet-gateway.service';
import { walletGiftEnabled, walletService } from './wallet.service';

/** กระเป๋าเงินของผู้ใช้ที่เข้าระบบ */
const r = routes('/wallet');

// ปิดรับรายการใหม่จากช่องทางอื่น แม้ลูกค้ายังเปิดหน้าเว็บเวอร์ชันเก่าอยู่
async function assertAlternativeTopup() {
  await assertFeature('wallet');
  if (walletTopupQrOnly()) throw errors.featureOff();
}

r.get('', async (c) => walletService.mine(await c.actor()));
r.get('/topups/methods', async (c) => {
  await assertFeature('wallet');
  const methods = await walletGatewayService.methods(await c.actor());
  const rules = creditRules.parse((await settingsService.getPublic()).payment_info?.wallet_credit ?? {});
  return { ...methods, gift: !walletTopupQrOnly() && await walletGiftEnabled(), rules };
});
r.post('/topups/quote', async (c) => {
  await assertFeature('wallet');
  const actor = await c.actor();
  const input = await c.body<{ method?: unknown }>();
  if (input?.method === 'bank' && walletTopupQrOnly()) throw errors.featureOff();
  return walletService.quote(actor, input);
});
r.post('/topups/gift/preview', async (c) => {
  await assertAlternativeTopup();
  return walletService.giftTopup(await c.actor(), await c.body(), false);
}, { rate: 'write' });
r.post(
  '/topups/gift',
  async (c) => {
    await assertAlternativeTopup();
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
    await assertAlternativeTopup();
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
    await assertAlternativeTopup();
    return walletService.submitTopup(await c.actor(), await c.body());
  },
  { status: 201, rate: 'write' },
);

export const walletController = r.list;
