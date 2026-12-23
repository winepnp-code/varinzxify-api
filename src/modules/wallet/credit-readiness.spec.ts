import { beforeAll, expect, it, vi } from 'vitest';

import type { Actor } from '../../common/guards/actor.guard';

// แยกจากฐานพัฒนาและผู้ให้บริการจริง ทดสอบด้วยค่าตั้งแบบเว็บที่ยังไม่ได้ลง seed
process.env.REDIS_URL = '';
process.env.SUPABASE_URL = '';
process.env.NEXT_PUBLIC_SUPABASE_URL = '';
process.env.OMISE_SECRET_KEY = '';
process.env.INVENTORY_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
process.env.WALLET_TOPUP_QR_ONLY = 'true';
const { useMemoryDb, localDb } = await import('../../database/local/local-database');
const config = await import('../../config/env.validation');
const { settingsService } = await import('../settings');
const { feelFreePaySettings } = await import('../payments/feelfreepay.config');
const { walletGatewayService } = await import('./wallet-gateway.service');
const customer: Actor = {
  userId: crypto.randomUUID(), email: null, roles: [], permissions: new Set(), mfaRequired: false,
};
const admin: Actor = { ...customer, permissions: new Set(['payments.manage']) };

// สร้าง PGlite และรัน migrations ทั้งหมด ให้เวลาเฉพาะขั้นเตรียมฐานเหมือนชุดทดสอบบัญชี
beforeAll(async () => {
  await useMemoryDb();
}, 30_000);

it('keeps the storefront usable without seeding payment channels or overwriting saved settings', async () => {
  const db = await localDb();
  await db.query("update public.store_settings set is_public = false where key in ('store', 'home_text', 'contact', 'payment_info', 'features')");
  const settings = await settingsService.getPublic();
  expect(settings.store.name).toBeTruthy();
  expect(settings.contact).toMatchObject({ channels: [], floating: false });
  expect(settings.home_text.hero_subtitle).toBe('');
  expect(settings.payment_info).toMatchObject({ promptpay: false, bank_transfer: false, truemoney: false });
  expect(await walletGatewayService.methods(customer)).toMatchObject({ promptpay: false });
  await db.query(`update public.store_settings set is_public = true, value = '{"name":"My shop"}' where key = 'store'`);
  expect((await settingsService.getPublic()).store.name).toBe('My shop');
});

it('reports missing FeelFreePay settings to payment admins only and requires both readable keys', async () => {
  const db = await localDb();
  const env = config.env();
  const spy = vi.spyOn(config, 'env').mockReturnValue({ ...env, API_URL: 'http://localhost:3001' });
  try {
    await expect(feelFreePaySettings.status(customer)).rejects.toMatchObject({ status: 403 });
    const { wallet_issues } = await feelFreePaySettings.status(admin);
    expect(wallet_issues.join(' ')).toMatch(/Merchant Token.*Secret Key.*HTTPS/);
    const { encryptSecret } = await import('../../shared/security/services/crypto.service');
    const token = encryptSecret('fixture-token', env.INVENTORY_ENCRYPTION_KEY!);
    const queryKey = encryptSecret('fixture-query', env.INVENTORY_ENCRYPTION_KEY!);
    await db.query(`insert into public.store_settings (key, value, is_public) values ('feelfreepay_credentials', $1, false)
      on conflict (key) do update set value = excluded.value`, [JSON.stringify({ token_enc: token, query_key_enc: queryKey })]);
    const payment = { promptpay: true, wallet_credit: { qr_provider: 'feelfreepay', receiver_name: '' } };
    await db.query("update public.store_settings set is_public = true, value = $1 where key = 'payment_info'", [JSON.stringify(payment)]);
    spy.mockReturnValue({ ...env, API_URL: 'https://api.example.test' });
    expect((await walletGatewayService.methods(customer)).promptpay).toBe(false);
    payment.wallet_credit.receiver_name = 'Fixture';
    await db.query("update public.store_settings set value = $1 where key = 'payment_info'", [JSON.stringify(payment)]);
    spy.mockReturnValue({ ...env, API_URL: 'http://localhost:3001' });
    expect((await walletGatewayService.methods(customer)).promptpay).toBe(false);
    spy.mockReturnValue({ ...env, API_URL: 'https://api.example.test' });
    expect((await walletGatewayService.methods(customer)).promptpay).toBe(true);
    const status = await feelFreePaySettings.status(admin);
    expect(status.wallet_issues).toEqual([]);
    expect(JSON.stringify(status)).not.toMatch(/fixture-|_enc|v1:/);
    expect(await settingsService.getPublic()).not.toHaveProperty('feelfreepay_credentials');
    await db.query(`update public.store_settings set value = value || '{"query_key_enc":"unreadable"}' where key = 'feelfreepay_credentials'`);
    expect((await walletGatewayService.methods(customer)).promptpay).toBe(false);
    expect((await feelFreePaySettings.status(admin)).wallet_issues).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
});
