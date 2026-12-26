import { mkdtempSync, readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Supabase จำลองทำงานกับ service จริงได้ครบ: ทุก GET endpoint ในฐานะแอดมิน + flow ลูกค้าสมัคร → ตะกร้า → สั่งซื้อ → ส่งสลิป → แอดมินอนุมัติ
 */
process.env.LOCAL_DATA_DIR = mkdtempSync(join(tmpdir(), 'vzx-local-'));
process.env.LOCAL_ADMIN_EMAIL = 'admin@test.local';
process.env.LOCAL_ADMIN_PASSWORD = 'admin-pass-1234';
process.env.STAFF_REQUIRE_MFA = 'false';
process.env.REDIS_URL = '';
process.env.WALLET_TOPUP_QR_ONLY = 'false';
process.env.INVENTORY_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
delete process.env.SUPABASE_URL;
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.WEPAY_PROXY_URL;

const { localDb, useMemoryDb } = await import('./local-database');
const { resetSchemaCache } = await import('./postgrest');
const { handleLocalSupabase, localSupabaseUrl } = await import('./gateway');
const { ROUTES, dispatch } = await import('../../app.module');
const { outboxHandlers } = await import('../../modules/premium/premium.outbox');
const { sendTopupAlerts } = await import('../../modules/wallet/topup-alerts');
const { runGameDelivery } = await import('../../modules/orders/game-delivery');
const { detectFontKind } = await import('../../modules/fonts/font-file');
const { reconcileWalletCharge } =
  await import('../../modules/wallet/wallet-gateway.service');

/** the browser's view: HTTP to /local-supabase without service rights */
const browser = () =>
  createClient(localSupabaseUrl(), 'local-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input, init) =>
        handleLocalSupabase(
          new Request(
            String(input instanceof Request ? input.url : input),
            init,
          ),
          false,
        ),
    },
  });

async function call(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const req = new Request(`http://localhost:3001/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await dispatch(
    req,
    path.split('?')[0]!.split('/').filter(Boolean),
  );
  const text = await res.text();
  return {
    status: res.status,
    body: text
      ? (JSON.parse(text) as {
          data?: unknown;
          error?: { message: string; code?: string };
        })
      : null,
  };
}

const VARIANT = {
  code: 'm1',
  name: '1 เดือน',
  sale_price_satang: 9900,
  delivery_mode: 'manual',
};

let adminToken = '';
const FIXTURE_BANK = '1234567890';

describe('Discord Gift and manual font email', () => {
  it('settles a signed Discord Gift once and reveals its link only to the buyer', async () => {
    const db = await localDb();
    const account = await browser().auth.signUp({ email: 'discord-gift-buyer@test.local', password: 'discord-gift-fixture' });
    const user = account.data.user!.id;
    const token = account.data.session!.access_token;
    const sku = '991000000000000001';
    const gift = 'https://discord.gift/FixtureGift2026';
    const secret = 'fixture-discord-webhook-key';
    const { receiveDiscordGift, workDiscordGifts } = await import('../../modules/discord-gifts/discord-gift-delivery');
    await db.query('update public.profiles set balance_satang = 20000 where id = $1', [user]);
    vi.stubEnv('DISCORD_GIFT_API_KEY', 'fixture-partner-key');
    vi.stubEnv('DISCORD_GIFT_WEBHOOK_SECRET', secret);
    vi.stubEnv('DISCORD_GIFT_ENABLED', 'true');
    let ref = '';
    const service = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/partner/products') return Response.json({ ok: true, items: [{ skuId: sku, productType: 0,
        nameTh: 'ของตกแต่งทดสอบ', resellerPriceThb: 55, discordPriceThb: 209 }] });
      if (path === '/partner/balance') return Response.json({ ok: true, balance: 500, workerOnline: true });
      expect(path).toBe('/partner/order');
      const data = JSON.parse(String(init?.body));
      expect(data).toMatchObject({ sku_id: sku, qty: 1, allow_manual: false });
      ref = data.partner_ref;
      return Response.json({ ok: true, orderNo: 'DG-FIXTURE', partnerRef: ref, status: 'queued', skuId: sku });
    });
    try {
      expect((await call('POST','/admin/discord-gifts/sync', adminToken)).body?.data).toEqual({ updated: 1 });
      expect((await call('PUT','/admin/discord-gifts/products', adminToken, { sku, mode: 'own', sale_satang: 5400 })).status).toBe(400);
      expect((await call('PUT','/admin/discord-gifts/products', adminToken, { sku, mode: 'own', sale_satang: 6500 })).status).toBe(200);
      const request = { sku, expected_satang: 6500, request_id: crypto.randomUUID() };
      const first = await call('POST','/discord-gifts/orders', token, request);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect((await call('POST','/discord-gifts/orders', token, request)).body?.data).toEqual(first.body?.data);
      const id = (first.body?.data as { order_id: string }).order_id;
      expect(await workDiscordGifts()).toBe(1);
      const raw = JSON.stringify({ event: 'order.completed', order: { orderNo: 'DG-FIXTURE', partnerRef: ref, status: 'completed', items: [{ skuId: sku, giftUrl: gift }] } });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = `sha256=${createHmac('sha256',secret).update(`${timestamp}.${raw}`).digest('hex')}`;
      const callback = (sig: string) => receiveDiscordGift(new Request('http://localhost:3001/api/webhooks/discord-gift', { method: 'POST', body: raw,
        headers: { 'X-DiscordGift-Timestamp': timestamp, 'X-DiscordGift-Signature': sig } }));
      expect(await callback('forged')).toBe(false);
      expect(await callback(signature)).toBe(true);
      expect(await callback(signature)).toBe(true);
      const order = `/discord-gifts/orders/${id}`;
      expect((await call('GET',order, adminToken)).status).toBe(404);
      expect((await call('GET',order,token)).body?.data).toMatchObject({ status: 'succeeded', gift_url: gift });
      expect((await call('GET','/me/profile',token)).body?.data).toMatchObject({ balance_satang: 13500 });
      expect((await db.query(`select count(*)::int as count from public.inventory where reserved_order_id = $1`,[id])).rows).toEqual([{ count: 1 }]);
      expect((await call('POST','/discord-gifts/orders', token, { ...request, request_id: crypto.randomUUID(), expected_satang: 5500 })).status).toBe(409);
      const second = await call('POST','/discord-gifts/orders', token, { ...request, request_id: crypto.randomUUID() });
      expect(second.status).toBe(201);
      const secondId = (second.body?.data as { order_id: string }).order_id;
      expect(await workDiscordGifts()).toBe(1);
      const refundBody = JSON.stringify({ event: 'order.refunded', order: { orderNo: 'DG-FIXTURE', partnerRef: ref, status: 'refunded' } });
      const refundSignature = `sha256=${createHmac('sha256',secret).update(`${timestamp}.${refundBody}`).digest('hex')}`;
      const refund = () => receiveDiscordGift(new Request('http://localhost:3001/api/webhooks/discord-gift', { method: 'POST', body: refundBody,
        headers: { 'X-DiscordGift-Timestamp': timestamp, 'X-DiscordGift-Signature': refundSignature } }));
      expect(await refund()).toBe(true);
      expect(await refund()).toBe(true);
      expect((await call('GET',`/discord-gifts/orders/${secondId}`,token)).body?.data).toMatchObject({ status: 'refunded', gift_url: null });
      expect((await call('GET','/me/profile',token)).body?.data).toMatchObject({ balance_satang: 13500 });
    } finally {
      service.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('keeps the shop working when the Discord migration has not been applied yet', async () => {
    const db = await localDb();
    vi.stubEnv('DISCORD_GIFT_ENABLED', 'true');
    vi.stubEnv('DISCORD_GIFT_API_KEY', 'dg_live_fixture');
    await db.exec('alter table public.discord_gift_connection rename to discord_gift_connection_off');
    try {
      const { runJob } = await import('../../jobs');
      expect([await runJob('discord-gift-catalog'), await runJob('discord-gift-delivery')].every((result) => result !== null)).toBe(true);
      expect((await call('GET', '/storefront/settings')).status).toBe(200);
      expect((await call('GET', '/discord-gifts')).body?.data).toMatchObject({ enabled: false, products: [] });
    } finally {
      await db.exec('alter table public.discord_gift_connection_off rename to discord_gift_connection');
      vi.unstubAllEnvs();
    }
  });

  // ร้านของตกแต่ง Discord: ราคาตามระดับ ค้นหา/หมวด และเส้นทางเงินเมื่อผู้ให้บริการส่งไม่ได้ (modules/discord-gifts)
  it('sells Discord items by price tier and never keeps money the partner did not charge', async () => {
    const db = await localDb();
    const account = await browser().auth.signUp({ email: 'discord-tier-buyer@test.local', password: 'discord-tier-fixture' });
    const user = account.data.user!.id;
    const token = account.data.session!.access_token;
    await db.query('update public.profiles set balance_satang = 50000 where id = $1', [user]);
    const wallet = async () => ((await call('GET', '/me/profile', token)).body!.data as { balance_satang: number }).balance_satang;
    const { workDiscordGifts } = await import('../../modules/discord-gifts/discord-gift-delivery');
    const item = (id: string, productType: number, nameTh: string, reference: number, cost: number, theme: string) => ({ skuId: id, productType, nameTh,
      nameEn: `EN ${id}`, categorySkuId: theme, categoryNameTh: `ธีม ${theme}`, discordPriceThb: reference, retailPriceThb: cost + 44, resellerPriceThb: cost });
    const cat = item('992000000000000001', 0, 'หูแมว (สีม่วง)', 250, 65, '71');
    const plate = item('992000000000000002', 2, 'ป้ายดวงดาว', 250, 65, '72');
    const bundle = item('992000000000000003', 1000, 'บันเดิลแมว', 440, 130, '71');
    const nitro = item('992000000000000004', 9999, 'Nitro', 250, 65, '71');
    let items = [cat, plate, bundle, nitro];
    let balance: unknown = { ok: true, balance: 500, workerOnline: true };
    let order: () => Response = () => { throw new Error('connection reset'); };
    let status: () => Response = () => Response.json({ ok: false, code: 'ORDER_NOT_FOUND' }, { status: 404 });
    let orders = 0;
    const service = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/partner/products') return Response.json({ ok: true, items, total: items.length });
      if (path === '/partner/balance') {
        const key = new Headers(init?.headers).get('X-API-Key');
        return key === 'dg_live_rejectedfixture00' ? Response.json({ ok: false, code: 'INVALID_API_KEY' }, { status: 401 }) : Response.json(balance);
      }
      if (path === '/partner/order_status') return status();
      expect(path).toBe('/partner/order');
      orders++;
      return order();
    });
    type Shop = { enabled: boolean; products: { sku: string; price_satang: number }[]; categories: { id: string; items: number }[]; total: number };
    const shop = async (query = '') => (await call('GET', `/discord-gifts${query}`)).body!.data as Shop;
    const skus = async (query?: string) => (await shop(query)).products.map((p) => p.sku);
    const connection = '/admin/discord-gifts/connection';
    const tiers = '/admin/discord-gifts/tiers';
    const buy = (sku: string, price_satang: number) => call('POST', '/discord-gifts/orders', token, { sku, expected_satang: price_satang, request_id: crypto.randomUUID() });
    const idOf = (res: Awaited<ReturnType<typeof buy>>) => (res.body!.data as { order_id: string }).order_id;
    try {
      // คีย์: ลองกับผู้ให้บริการก่อนบันทึก เก็บแบบเข้ารหัส ลูกค้าแก้ไม่ได้
      expect((await call('PUT', connection, token, { enabled: true })).status).toBe(403);
      expect((await call('PUT', connection, adminToken, { enabled: true })).status).toBe(409);
      expect((await call('PUT', connection, adminToken, { api_key: 'dg_live_rejectedfixture00' })).body?.error?.code).toBe('discord_gift_key_rejected');
      expect((await call('PUT', connection, adminToken, { api_key: 'dg_live_acceptedfixture00', enabled: true })).body?.data).toEqual({ enabled: true });
      const saved = (await db.query<{ api_key_enc: string }>('select api_key_enc from public.discord_gift_connection')).rows[0]!;
      expect(saved.api_key_enc).toMatch(/^v1:/);
      expect(JSON.stringify((await call('GET', '/admin/discord-gifts', adminToken)).body)).not.toContain('acceptedfixture');

      // ซิงก์แล้วได้ราคาปลีกอัตโนมัติทันที · Nitro ถูกตัดออก
      expect((await call('POST', '/admin/discord-gifts/sync', adminToken)).body?.data).toEqual({ updated: 3 });
      const price = async (sku: string) => (await shop()).products.find((p) => p.sku === sku)?.price_satang;
      expect([await price(cat.skuId), await price(bundle.skuId)]).toEqual([8900, 15900]);
      // ราคาส่งเปลี่ยน → ราคาปลีกตาม · ทุน + 15% (อย่างน้อย 24) ลงท้าย 9 ไม่เกินราคาแนะนำที่ยังมีกำไร
      const wholesale = async (cost: number, retail: number) => {
        items = [cat, plate, { ...bundle, resellerPriceThb: cost, retailPriceThb: retail }, nitro];
        await call('POST', '/admin/discord-gifts/sync', adminToken);
        return price(bundle.skuId);
      };
      expect([await wholesale(130, 130), await wholesale(135, 135), await wholesale(320, 320), await wholesale(380, 420)])
        .toEqual([15900, 15900, 36900, 42000]);
      await wholesale(130, 174);
      // ปิดขายระดับนั้น / เปิดกลับเป็นอัตโนมัติ (sale_satang ว่าง)
      const auto = { scope: 'bundle', reference_satang: 44000, sale_satang: null, reseller_satang: null };
      await call('PUT', tiers, adminToken, { tiers: [{ ...auto, active: false }] });
      expect(await price(bundle.skuId)).toBeUndefined();
      await call('PUT', tiers, adminToken, { tiers: [{ ...auto, active: true }] });
      expect(await price(bundle.skuId)).toBe(15900);
      const tier = { scope: 'single', reference_satang: 25000, sale_satang: 9900, reseller_satang: null as number | null, active: true };
      expect((await call('PUT', tiers, adminToken, { tiers: [{ ...tier, sale_satang: 6400 }] })).status).toBe(400);
      expect((await call('PUT', tiers, adminToken, { tiers: [tier] })).status).toBe(200);
      expect(await price(cat.skuId)).toBe(9900);

      // ราคาส่ง: เห็นและซื้อได้เฉพาะตัวแทน · ลูกค้าทั่วไปไม่เห็นและใช้ราคาส่งซื้อไม่ได้
      const seen = async () => ((await call('GET', '/discord-gifts?kind=decoration', token)).body!.data as { reseller: boolean; products: unknown[] });
      expect(JSON.stringify(await seen())).not.toContain('reseller_satang');
      expect(await seen()).toMatchObject({ reseller: false, products: [{ price_satang: 9900, normal_satang: null }] });
      expect((await buy(cat.skuId, 7500)).body?.error?.code).toBe('discord_gift_price_changed');
      await db.query("insert into public.user_roles (user_id, role_code) values ($1, 'reseller')", [user]);
      expect(await seen()).toMatchObject({ reseller: true, products: [{ price_satang: 7500, normal_satang: 9900 }] });
      expect((await buy(cat.skuId, 9900)).body?.error?.code).toBe('discord_gift_price_changed');
      for (const reseller_satang of [6400, 10000]) { // ต่ำกว่าทุน / แพงกว่าราคาปลีก
        expect((await call('PUT', tiers, adminToken, { tiers: [{ ...tier, reseller_satang }] })).status).toBe(400);
      }
      await call('PUT', tiers, adminToken, { tiers: [{ ...tier, reseller_satang: 7000 }] });
      expect(await seen()).toMatchObject({ products: [{ price_satang: 7000 }] });
      order = () => Response.json({ ok: false, code: 'INSUFFICIENT_BALANCE' }, { status: 402 });
      const wholesaleOrder = idOf(await buy(cat.skuId, 7000));
      expect(await wallet()).toBe(43000);
      await workDiscordGifts(wholesaleOrder);
      expect(await wallet()).toBe(50000);
      orders = 0;
      await db.query("delete from public.user_roles where user_id = $1 and role_code = 'reseller'", [user]);
      expect(await seen()).toMatchObject({ reseller: false, products: [{ price_satang: 9900 }] });
      expect((await call('PUT', tiers, adminToken, { tiers: [{ scope: 'bundle', reference_satang: 44000, sale_satang: 15000, reseller_satang: null, active: true }] })).status).toBe(200);

      // หมวด ธีม ค้นหา เรียงราคา
      expect(await skus('?kind=nameplate')).toEqual([plate.skuId]);
      expect(await skus('?category=71')).toEqual([cat.skuId, bundle.skuId]);
      expect(await skus('?sort=price-desc')).toEqual([bundle.skuId, cat.skuId, plate.skuId]);
      expect(await skus(`?q=${encodeURIComponent('หูแมว (สีม่วง)')}`)).toEqual([cat.skuId]);
      expect(await skus(`?q=${encodeURIComponent('หูแมว')}`)).toEqual([cat.skuId]);
      expect(await skus('?page=9')).toEqual([]);
      // ลิงก์แชร์ชุดของห้องลองสวม: เฉพาะชิ้นที่ระบุ ชิ้นที่ไม่มีขายไม่โผล่ · รูปแบบผิดไม่ได้ทั้งร้าน
      expect((await skus(`?skus=${plate.skuId},${cat.skuId},999`)).sort()).toEqual([cat.skuId, plate.skuId].sort());
      expect((await call('GET', '/discord-gifts?skus=1,2,3,4,5,6')).status).toBe(400);
      expect((await shop()).categories).toEqual([{ id: '71', name: 'ธีม 71', items: 2 }, { id: '72', name: 'ธีม 72', items: 1 }]);

      // ราคาเฉพาะชิ้น / ซ่อน / กลับไปใช้ราคาระดับ
      const product = '/admin/discord-gifts/products';
      await call('PUT', product, adminToken, { sku: plate.skuId, mode: 'own', sale_satang: 8000 });
      expect((await shop('?kind=nameplate')).products[0]).toMatchObject({ price_satang: 8000 });
      await call('PUT', product, adminToken, { sku: plate.skuId, mode: 'hidden' });
      expect(await skus('?kind=nameplate')).toEqual([]);
      await call('PUT', product, adminToken, { sku: plate.skuId, mode: 'tier' });
      expect((await shop('?kind=nameplate')).products[0]).toMatchObject({ price_satang: 9900 });

      // บอทปิด / เครดิตตัวแทนไม่พอ → ไม่หักเงิน ไม่สั่ง
      balance = { ok: true, balance: 500, workerOnline: false };
      expect((await buy(cat.skuId, 9900)).body?.error?.code).toBe('discord_gift_unavailable');
      balance = { ok: true, balance: 64.99, workerOnline: true };
      expect((await buy(cat.skuId, 9900)).body?.error?.code).toBe('discord_gift_unavailable');
      balance = { ok: true, balance: 500, workerOnline: true };
      expect((await buy(cat.skuId, 9800)).body?.error?.code).toBe('discord_gift_price_changed');
      expect([await wallet(), orders]).toEqual([50000, 0]);

      // ผู้ให้บริการปฏิเสธคำสั่งแรก = ไม่ตัดเครดิต → คืนเงินทันที ครั้งเดียว
      order = () => Response.json({ ok: false, code: 'INSUFFICIENT_BALANCE' }, { status: 402 });
      const rejected = idOf(await buy(cat.skuId, 9900));
      expect(await wallet()).toBe(40100);
      expect(await workDiscordGifts(rejected)).toBe(1);
      expect(await workDiscordGifts(rejected)).toBe(0);
      expect((await call('GET', `/discord-gifts/orders/${rejected}`, token)).body?.data).toMatchObject({ status: 'refunded', gift_url: null });
      expect(await wallet()).toBe(50000);

      // เน็ตหลุด = ไม่รู้ผล → ห้ามคืนเงิน แม้รอบถัดไปจะถูกปฏิเสธ
      order = () => { throw new Error('connection reset'); };
      const unknown = idOf(await buy(cat.skuId, 9900));
      const due = () => db.query('update public.discord_gift_jobs set available_at = now() where order_id = $1', [unknown]);
      const state = async () => ((await call('GET', `/discord-gifts/orders/${unknown}`, token)).body!.data as { status: string }).status;
      await workDiscordGifts(unknown);
      order = () => Response.json({ ok: false, code: 'WORKER_OFFLINE' }, { status: 503 });
      await due();
      await workDiscordGifts(unknown);
      expect([await state(), await wallet()]).toEqual(['processing', 40100]);

      // ค้างเกิน 30 นาที → รอตรวจสอบ และไม่สั่งซ้ำอีก
      await db.query("update public.discord_gift_jobs set created_at = now() - interval '31 minutes', available_at = now() where order_id = $1", [unknown]);
      await workDiscordGifts(unknown);
      expect(await state()).toBe('review');
      const before = orders;
      await due();
      expect(await workDiscordGifts(unknown)).toBe(1);
      expect([await state(), orders]).toEqual(['review', before]);

      // แอดมินคืนเงินได้เฉพาะเมื่อผู้ให้บริการยืนยันว่าไม่มีบิล
      const refund = `/admin/discord-gifts/orders/${unknown}/refund`;
      status = () => Response.json({ ok: true, orderNo: 'DG-LATE', partnerRef: `VZX-DG-${unknown}`, status: 'processing' });
      expect((await call('POST', refund, adminToken)).body?.error?.code).toBe('discord_gift_exists');
      expect(await wallet()).toBe(40100);
      status = () => Response.json({ ok: true, orderNo: 'DG-LATE', partnerRef: `VZX-DG-${unknown}`, status: 'refunded' });
      expect((await call('POST', refund, adminToken)).body?.data).toEqual({ refunded: true });
      expect((await call('POST', refund, adminToken)).status).toBe(409);
      expect(await wallet()).toBe(50000);

      // ผู้ให้บริการเลิกขาย → หายจากหน้าร้านหลังซิงก์
      items = [cat, bundle];
      await call('POST', '/admin/discord-gifts/sync', adminToken);
      expect(await skus()).toEqual([cat.skuId, bundle.skuId]);
    } finally {
      service.mockRestore();
      await db.query('delete from public.discord_gift_connection');
    }
  });

  it('offers legacy email delivery only for manual font packages outside all license tiers', async () => {
    const db = await localDb();
    const path = '/admin/settings/channels';
    const original = (await call('GET', path, adminToken)).body!.data as Record<string, unknown>;
    await db.query("insert into public.font_license_tiers (code, name, active) values ('paused_test', 'ปิดขาย', false)");
    const fixture = await db.query<{ id: string; code: string }>(`
      with font as (
        insert into public.products (category_id, slug, name, kind, status)
          select id, 'fixture-email-picker', 'ฟอนต์ทางอีเมล', 'font', 'active' from public.categories where active limit 1 returning id
      )
      insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode)
        select font.id, code, code, 3900, 'manual' from font cross join (values ('legacy'), ('paused_test')) v(code)
        returning id, code`);
    try {
      await call('PUT', path, adminToken, { ...original, fonts: true });
      const detail = async () => (await call('GET', '/fonts/items/fixture-email-picker')).body?.data;
      const legacy = fixture.rows.find((v) => v.code === 'legacy')!.id;
      expect(await detail()).toMatchObject({ licenses: [], email_variant_ids: [legacy] });
      await db.query("update public.product_variants set delivery_mode = 'inventory' where id = $1", [legacy]);
      expect(await detail()).toMatchObject({ licenses: [], email_variant_ids: [] });
      await db.query("update public.product_variants set delivery_mode = 'manual' where id = $1", [legacy]);
      const paused = fixture.rows.find((v) => v.code === 'paused_test')!.id;
      await db.query("update public.product_variants set code = 'personal' where id = $1", [paused]);
      expect(await detail()).toMatchObject({ licenses: [{ variant_id: paused }], email_variant_ids: [] });
    } finally {
      await call('PUT', path, adminToken, original);
      await db.query("update public.products set status = 'archived' where slug = 'fixture-email-picker'");
      await db.query("delete from public.font_license_tiers where code = 'paused_test'");
    }
  });

  it('stops selling a disabled font tier even if the item is already in a cart', async () => {
    const db = await localDb();
    const email = 'tier-buyer@test.local';
    const account = await browser().auth.signUp({ email, password: 'tier-buyer-fixture' });
    const token = account.data.session!.access_token;
    const user = account.data.user!.id;
    const code = 'tier_fixture';
    await db.query('update public.profiles set balance_satang = 5000 where id = $1', [user]);
    const tier = (await db.query<{ id: string }>(
      "insert into public.font_license_tiers (code, name) values ($1, 'สิทธิ์ทดสอบ') returning id", [code],
    )).rows[0]!;
    const variants = await db.query<{ id: string; code: string }>(`
      with font as (
        insert into public.products (category_id, slug, name, kind, status)
          select id, 'fixture-tier', 'Tier Fixture', 'font', 'active' from public.categories where active limit 1 returning id
      )
      insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode)
        select font.id, v.code, v.code, v.price, 'manual' from font
        cross join (values ($1, 2900), ('commercial', 3900)) v(code, price)
        returning id, code`, [code]);
    const variant = variants.rows.find((v) => v.code === code)!.id;
    await db.query("insert into public.font_banners (title, product_slug, tier_code) values ('Tier banner', 'fixture-tier', $1)", [code]);
    await db.query("insert into public.font_deals (title, qty, tier_code, discount_percent) values ('Tier deal', 2, $1, 10)", [code]);
    const path = '/admin/settings/channels';
    const channels = (await call('GET', path, adminToken)).body!.data as Record<string, unknown>;
    const tierPath = '/admin/r/font_license_tiers';
    const toggle = async (active: boolean) => {
      const res = await call('PATCH', `${tierPath}/${tier.id}/toggle`, adminToken, { field: 'active', value: active });
      expect(res.status).toBe(200);
    };
    try {
      await call('PUT', path, adminToken, { ...channels, fonts: true });
      expect((await call('POST', '/cart', token, { variant_id: variant })).status).toBeLessThan(300);
      await toggle(false);
      // ปิดสิทธิ์กลางโดยไม่เปลี่ยนสวิตช์ของแพ็กเกจที่ฟอนต์แต่ละตัวตั้งไว้
      const cart = await call('GET', '/cart', token);
      expect(cart.body!.data).toMatchObject({ count: 0, subtotal_satang: 0, lines: [{ variant: { active: false } }] });
      const [line] = (cart.body!.data as { lines: { id: string }[] }).lines;
      expect((await call('PATCH', '/cart', token, { item_id: line!.id, quantity: 2 })).status).toBe(409);
      const detail = await call('GET', '/products/fixture-tier');
      expect(detail.body!.data).toMatchObject({ variants: [{ code: 'commercial' }] });
      const list = await call('GET', '/products?kind=font&q=Tier%20Fixture');
      expect(list.body!.data).toMatchObject([{ from_price_satang: 3900 }]);
      const home = async () => (await call('GET', '/fonts/home')).body!.data as { deals: unknown[]; banners: unknown[] };
      const closed = await home();
      expect(closed.banners).not.toContainEqual(expect.objectContaining({ title: 'Tier banner' }));
      expect(closed.deals).not.toContainEqual(expect.objectContaining({ tier_code: code }));
      const order = await call('POST', '/orders', token, {
        payment_method: 'wallet', email, accept_terms: true, idempotency_key: crypto.randomUUID(),
      });
      expect(order.body?.error?.code).toBe('variant_unavailable');
      expect(order.status).toBe(409);
      expect((await call('POST', '/cart', token, { variant_id: variant })).status).toBe(409);
      // ตรวจซ้ำในธุรกรรมจริง หากสวิตช์เปลี่ยนหลัง API ตรวจตะกร้าไปแล้ว
      await expect(db.query(
        "select public.place_order($1, $2, $3::jsonb, 'wallet')",
        [user, email, JSON.stringify([{ variant_id: variant, quantity: 1 }])],
      )).rejects.toThrow('variant_unavailable');
      expect((await db.query('select id from public.orders where user_id = $1', [user])).rows).toHaveLength(0);
      expect((await db.query('select balance_satang from public.profiles where id = $1', [user])).rows[0]).toEqual({ balance_satang: 5000 });
      await toggle(true);
      const reopened = await home();
      expect(reopened.banners).toContainEqual(expect.objectContaining({ title: 'Tier banner', price_satang: 2900 }));
      expect(reopened.deals).toContainEqual(expect.objectContaining({ tier_code: code }));
      expect((await call('GET', '/cart', token)).body!.data).toMatchObject({ count: 1, subtotal_satang: 2900 });
    } finally {
      await call('PUT', path, adminToken, channels);
      await db.query('delete from public.font_deals where tier_code = $1', [code]);
      await db.query('delete from public.font_banners where tier_code = $1', [code]);
      await db.query("update public.products set status = 'archived' where slug = 'fixture-tier'");
      await db.query('delete from public.font_license_tiers where code = $1', [code]);
    }
  });

  it('confirms a paid font was emailed once and keeps the order email', async () => {
    const db = await localDb();
    const account = await browser().auth.signUp({ email: 'font-email-buyer@test.local', password: 'font-email-fixture' });
    const user = account.data.user!.id;
    const email = 'font-delivery@test.local';
    const result = await db.query<{ id: string }>(`with product as (
      insert into public.products (category_id, slug, name, kind, status)
        select id, 'fixture-font-email', 'ฟอนต์ทดสอบ', 'font', 'draft' from public.categories limit 1 returning id
    ), variant as (
      insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode)
        select id, 'fixture', 'สิทธิ์ทดสอบ', 1000, 'manual' from product returning id
    ), purchase as (
      insert into public.orders(user_id, email, subtotal_satang, amount_satang, payment_method, status, paid_at)
        values ($1,$2,1000,1000,'wallet','processing',now()) returning id
    ) insert into public.order_items(order_id, variant_id, unit_price_satang, delivery_mode_snapshot)
      select purchase.id, variant.id, 1000, 'manual' from purchase cross join variant returning id`, [user,email]);
    const id = result.rows[0]!.id;
    const path = `/admin/order-items/${id}/font-email-sent`;
    expect((await call('POST',path,account.data.session!.access_token)).status).toBe(403);
    expect((await call('POST',path,adminToken)).status).toBe(200);
    expect((await call('POST',path,adminToken)).status).toBe(200);
    const state = await db.query(`select o.email,o.status,i.delivery_note,
      (select count(*)::int from public.notifications n where n.user_id = o.user_id and n.title = 'ร้านส่งฟอนต์ไปทางอีเมลแล้ว') as notices
      from public.order_items i join public.orders o on o.id = i.order_id where i.id = $1`, [id]);
    expect(state.rows).toEqual([{ email, status: 'delivered', delivery_note: 'font_email_sent', notices: 1 }]);
  });

  // ร้านฟอนต์: ออกใบอนุญาต → รอไฟล์ → แอดมินอัปไฟล์ → โหลด/ใบรับรอง/ตรวจสอบ/เพิกถอน (modules/fonts)
  it('issues font licenses once, releases them when the file arrives, and verifies/revokes', async () => {
    const db = await localDb();
    const account = await browser().auth.signUp({ email: 'font-license-buyer@test.local', password: 'font-license-fixture' });
    const user = account.data.user!.id;
    const token = account.data.session!.access_token;
    const other = await browser().auth.signUp({ email: 'font-license-other@test.local', password: 'font-license-fixture' });
    const ids = await db.query<{ font: string; bundle: string; order_id: string }>(`with cat as (
      insert into public.categories (slug, name, kind, color) values ('fixture-font-family', 'เครือทดสอบ', 'font', 'mint') returning id
    ), font as (
      insert into public.products (category_id, slug, name, kind, status)
        select id, 'fixture-font-license', 'ฟอนต์ใบอนุญาต', 'font', 'active' from cat returning id
    ), bundle as (
      insert into public.products (category_id, slug, name, kind, status)
        select id, 'fixture-font-bundle', 'ชุดฟอนต์ทดสอบ', 'font', 'active' from cat returning id
    ), details as (
      insert into public.font_details (product_id, is_bundle) select id, true from bundle returning product_id
    ), items as (
      insert into public.font_bundle_items (bundle_id, font_id) select bundle.id, font.id from bundle cross join font returning bundle_id
    ), variants as (
      insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode)
        select id, 'commercial', 'Commercial', 5500, 'manual'::public.delivery_mode from font
        union all select id, 'commercial', 'Commercial', 9900, 'manual'::public.delivery_mode from bundle
      returning id, product_id, sale_price_satang
    ), purchase as (
      insert into public.orders(user_id, email, subtotal_satang, amount_satang, payment_method, status, paid_at)
        values ($1, 'font-license-buyer@test.local', 15400, 15400, 'wallet', 'processing', now()) returning id
    ), lines as (
      insert into public.order_items(order_id, variant_id, unit_price_satang, delivery_mode_snapshot)
        select purchase.id, variants.id, variants.sale_price_satang, 'manual' from purchase cross join variants returning order_id
    ) select (select id from font) as font, (select id from bundle) as bundle, (select order_id from lines limit 1) as order_id,
        (select count(*) from details) + (select count(*) from items) as _`, [user]);
    const { font, order_id } = ids.rows[0]!;
    // ทดสอบบันทึกสมาชิกในชุดตอนที่ฟอนต์ยังอยู่ในร้าน ก่อนเก็บถาวรเพื่อทดสอบสิทธิ์ลูกค้าเดิม
    const saved = await call('PUT', `/admin/fonts/products/${ids.rows[0]!.bundle}`, adminToken, {
      tags: ['น่ารัก'], is_bundle: true, bundle_font_ids: [font],
    });
    expect(saved.status).toBe(200);
    expect((await db.query(`select font_id from public.font_bundle_items where bundle_id = $1`, [ids.rows[0]!.bundle])).rows).toEqual([{ font_id: font }]);
    // ซ่อนจากหน้าร้านทันที (ไม่ให้ปนแคตตาล็อกของเทสต์ channels) · การออกใบ/โหลดไฟล์ไม่ขึ้นกับสถานะสินค้า
    await db.query(`update public.products set status = 'archived' where slug in ('fixture-font-license', 'fixture-font-bundle')`);

    // ออกใบตอนเปิดคลังฟอนต์ (เก็บตก) · เรียกซ้ำไม่ออกใบซ้ำ · ซื้อเดี่ยว + ชุด = 2 ใบของฟอนต์เดียวกัน
    const first = await call('GET', '/fonts/licenses', token);
    expect(first.status).toBe(200);
    expect(first.body?.data).toHaveLength(2);
    expect((await call('GET', '/fonts/licenses', token)).body?.data).toHaveLength(2);
    const licenses = first.body!.data as { id: string; license_no: string; verify_token: string; bundle: unknown; font: { has_file: boolean } }[];
    expect(licenses.every((l) => /^VZF-\d{4}-\d{6}$/.test(l.license_no) && !l.font.has_file)).toBe(true);
    // ออกใบแล้วสร้าง PDF ไว้ล่วงหน้าทุกใบ (fontService.preparePdfs)
    expect((await db.query(`select count(*)::int as n from public.font_licenses where order_id = $1 and pdf_path is not null`, [order_id])).rows).toEqual([{ n: 2 }]);
    expect(licenses.filter((l) => l.bundle)).toHaveLength(1);
    const license = licenses[0]!;
    // ยังไม่มีไฟล์ขาย → รอ (คำสั่งซื้อยังไม่ส่งมอบ)
    expect((await call('GET', `/fonts/licenses/${license.id}/download`, token)).body?.error?.code).toBe('font_file_pending');
    expect((await db.query(`select status from public.orders where id = $1`, [order_id])).rows).toEqual([{ status: 'processing' }]);

    // แอดมินอัปไฟล์: ไฟล์ปลอม (ไม่ใช่ฟอนต์) ถูกปฏิเสธ · ไฟล์ .ttf จริงผ่าน แล้วปิดคำสั่งซื้อที่รอไฟล์
    const upload = async (ext: string, bytes: Uint8Array) => {
      const signed = await call('POST', `/admin/fonts/products/${font}/upload`, adminToken, { slot: 'file', ext });
      expect(signed.status).toBe(200);
      const { path, token: uploadToken, content_type } = signed.body!.data as { path: string; token: string; content_type: string };
      const up = await browser().storage.from('font-files').uploadToSignedUrl(path, uploadToken, bytes, { contentType: content_type });
      expect(up.error).toBeNull();
      return call('POST', `/admin/fonts/products/${font}/attach`, adminToken, { slot: 'file', path, file_name: 'FixtureFont.ttf' });
    };
    expect((await call('POST', `/admin/fonts/products/${font}/upload`, token, { slot: 'file', ext: 'ttf' })).status).toBe(403);
    expect((await upload('ttf', new TextEncoder().encode('not a font file at all'))).status).toBe(400);
    const ttf = new Uint8Array(64);
    ttf.set([0x00, 0x01, 0x00, 0x00]);
    const attached = await upload('ttf', ttf);
    expect(attached.status).toBe(200);
    expect((attached.body?.data as { released: number }).released).toBe(0); // ใบออกไปแล้วตอนเปิดคลัง → แค่ปิดรายการ
    expect((await db.query(`select status from public.orders where id = $1`, [order_id])).rows).toEqual([{ status: 'delivered' }]);
    const stored = (await db.query<{ file_path: string }>(`select file_path from public.font_details where product_id = $1`, [font])).rows[0]!;
    expect((await browser().storage.from('font-files').download(stored.file_path)).error).not.toBeNull(); // bucket ส่วนตัว

    // โหลดไฟล์ได้เฉพาะเจ้าของ
    const dl = await call('GET', `/fonts/licenses/${license.id}/download`, token);
    expect(dl.status).toBe(200);
    expect(dl.body?.data).toMatchObject({ filename: 'FixtureFont.ttf', expires_in: 300 });
    expect((await call('GET', `/fonts/licenses/${license.id}/download`, other.data.session!.access_token)).status).toBe(404);
    // ปุ่มเดียวได้ 2 ไฟล์: ฟอนต์ + ใบอนุญาต PDF · นับดาวน์โหลด 1 ครั้ง
    const before = (await db.query<{ n: number }>(`select download_count as n from public.font_licenses where id = $1`, [license.id])).rows[0]!.n;
    const both = await call('GET', `/fonts/licenses/${license.id}/files`, token);
    expect(both.status).toBe(200);
    expect(both.body?.data).toMatchObject({
      font: { filename: 'FixtureFont.ttf' }, certificate: { filename: `${license.license_no}.pdf` }, expires_in: 300,
    });
    expect((await db.query(`select download_count as n from public.font_licenses where id = $1`, [license.id])).rows).toEqual([{ n: before + 1 }]);
    expect((await call('GET', `/fonts/licenses/${license.id}/files`, other.data.session!.access_token)).status).toBe(404);

    // ชื่อผู้ถือสิทธิ์ตั้งได้ครั้งเดียว · ใบรับรอง PDF ออกได้
    expect((await call('PATCH', `/fonts/licenses/${license.id}/holder`, token, { holder_name: 'ร้านทดสอบ จำกัด' })).status).toBe(200);
    expect((await call('PATCH', `/fonts/licenses/${license.id}/holder`, token, { holder_name: 'คนอื่น' })).status).toBe(409);
    const cert = await call('GET', `/fonts/licenses/${license.id}/certificate`, token);
    expect(cert.status).toBe(200);
    expect(cert.body?.data).toMatchObject({ filename: `${license.license_no}.pdf` });

    // หน้าตรวจสอบสาธารณะ (QR/เลขใบ) ไม่ส่งอีเมล · เพิกถอนแล้วขึ้น revoked และโหลดไฟล์ไม่ได้
    const check = await call('GET', `/fonts/verify/${license.verify_token}`);
    expect(check.body?.data).toMatchObject({ license_no: license.license_no, status: 'active', holder_name: 'ร้านทดสอบ จำกัด' });
    expect(JSON.stringify(check.body)).not.toContain('font-license-buyer');
    expect((await call('GET', `/fonts/verify?no=${license.license_no}`)).body?.data).toMatchObject({ status: 'active' });
    expect((await call('GET', '/fonts/verify?no=VZF-2000-999999')).status).toBe(404);
    // ใบที่ยังไม่ตั้งชื่อ: ชื่อโปรไฟล์ค่าเริ่มต้น (= หน้าอีเมล) ต้องไม่โผล่บนหน้าสาธารณะ
    const unnamed = await call('GET', `/fonts/verify/${licenses[1]!.verify_token}`);
    expect(unnamed.status).toBe(200);
    expect(JSON.stringify(unnamed.body)).not.toContain('font-license-buyer');

    // "ใช้งานได้กับ" ติ๊กได้หลายแอป → ข้อความยาวเกิน 200 ได้ (สูงสุด 600 · migration 20270114000000_font_compatible_apps.sql)
    const manyApps = Array.from({ length: 30 }, (_, i) => `แอปทดสอบ ${i + 1}`).join(', ');
    expect(manyApps.length).toBeGreaterThan(200);
    expect((await call('PUT', `/admin/fonts/products/${font}`, adminToken, { compatible_apps: manyApps })).status).toBe(200);
    expect((await db.query(`select compatible_apps from public.font_details where product_id = $1`, [font])).rows[0]).toEqual({ compatible_apps: manyApps });
    expect((await call('PUT', `/admin/fonts/products/${font}`, adminToken, { compatible_apps: 'x'.repeat(601) })).status).toBe(400);
    expect((await call('POST', `/admin/fonts/licenses/${license.id}/revoke`, adminToken, { reason: 'คืนเงินแล้ว' })).status).toBe(200);
    expect((await call('GET', `/fonts/verify/${license.verify_token}`)).body?.data).toMatchObject({ status: 'revoked' });
    expect((await call('GET', `/fonts/licenses/${license.id}/download`, token)).status).toBe(403);
    expect((await call('GET', `/fonts/licenses/${license.id}/files`, token)).status).toBe(403);
  });

  // หน้าจัดการฟอนต์ /admin/fonts: สร้างฟอนต์ + ราคาตามสิทธิ์ในขั้นเดียว · สต๊อกบอกพร้อมขาย/ขาดอะไร (fonts/font.admin.ts)
  it('creates fonts with tier prices and lists stock readiness', async () => {
    const db = await localDb();
    const family = (await db.query<{ id: string }>(
      `insert into public.categories (slug, name, kind) values ('fixture-font-manager', 'เครือจัดการ', 'font') returning id`,
    )).rows[0]!.id;
    const shopCat = (await db.query<{ id: string }>(`select id from public.categories where kind <> 'font' limit 1`)).rows[0]!.id;
    const body = {
      name: 'Manager Fixture ฟอนต์', category_id: family, status: 'active', custom_prices: true,
      prices: [
        { tier_code: 'personal', sale_price_satang: 9900 },
        { tier_code: 'commercial', sale_price_satang: 19900, original_price_satang: 29900 },
      ],
    };
    // ต้องเป็นแอดมิน · เครือต้องเป็นหมวดฟอนต์ · สร้างใหม่ต้องมีราคาอย่างน้อย 1 สิทธิ์ · สิทธิ์ต้องมีจริง
    expect((await call('POST', '/admin/fonts', undefined, body)).status).toBe(401);
    expect((await call('POST', '/admin/fonts', adminToken, { ...body, category_id: shopCat })).status).toBe(400);
    expect((await call('POST', '/admin/fonts', adminToken, { ...body, prices: [] })).status).toBe(400);
    expect((await call('POST', '/admin/fonts', adminToken, { ...body, prices: [{ tier_code: 'nope', sale_price_satang: 100 }] })).status).toBe(400);
    const created = await call('POST', '/admin/fonts', adminToken, body);
    expect(created.status).toBe(201);
    const { id, slug } = created.body!.data as { id: string; slug: string };
    expect(slug).toBe('manager-fixture');
    // ชื่อซ้ำ = slug ต่อท้ายให้เอง · slug ที่ตั้งเองซ้ำ = 409
    const again = await call('POST', '/admin/fonts', adminToken, { ...body, status: 'draft' });
    expect((again.body!.data as { slug: string }).slug).toMatch(/^manager-fixture-[0-9a-f]{6}$/);
    expect((await call('POST', '/admin/fonts', adminToken, { ...body, slug: 'manager-fixture' })).status).toBe(409);
    const variants = async () => (await db.query(
      `select code, delivery_mode, active, sale_price_satang from public.product_variants where product_id = $1 order by sort`, [id],
    )).rows;
    expect(await variants()).toEqual([
      { code: 'personal', delivery_mode: 'manual', active: true, sale_price_satang: 9900 },
      { code: 'commercial', delivery_mode: 'manual', active: true, sale_price_satang: 19900 },
    ]);
    expect((await db.query(`select kind from public.products where id = $1`, [id])).rows).toEqual([{ kind: 'font' }]);
    expect((await db.query(`select product_id from public.font_details where product_id = $1`, [id])).rows).toHaveLength(1);

    // แก้ราคา + เอาติ๊ก personal ออก → แพ็กเกจ personal ถูกปิด (ไม่ลบ)
    const updated = await call('PUT', `/admin/fonts/${id}`, adminToken, {
      ...body, prices: [{ tier_code: 'commercial', sale_price_satang: 15900 }],
    });
    expect(updated.status).toBe(200);
    expect(await variants()).toEqual([
      { code: 'personal', delivery_mode: 'manual', active: false, sale_price_satang: 9900 },
      { code: 'commercial', delivery_mode: 'manual', active: true, sale_price_satang: 15900 },
    ]);
    const detail = (await call('GET', `/admin/fonts/products/${id}`, adminToken)).body!.data as {
      product: { name: string }; prices: { tier_code: string; active: boolean; sale_price_satang: number | null }[];
    };
    expect(detail.product.name).toBe('Manager Fixture ฟอนต์');
    expect(detail.prices.find((p) => p.tier_code === 'commercial')).toMatchObject({ active: true, sale_price_satang: 15900 });
    expect(detail.prices.find((p) => p.tier_code === 'personal')).toMatchObject({ active: false });

    // สต๊อก: ยังไม่มีไฟล์ขาย = ยังไม่พร้อม · ร่าง = ขาด draft · ค้นด้วยชื่อ
    type Row = { id: string; ready: boolean; missing: string[]; priced_tiers: number; from_price_satang: number | null };
    const list = (await call('GET', '/admin/fonts?q=manager%20fixture', adminToken)).body!.data as {
      items: Row[]; summary: Record<string, number>;
    };
    expect(list.items).toHaveLength(2);
    expect(list.summary).toMatchObject({ all: 2, ready: 0, not_ready: 2, draft: 1 });
    expect(list.items.find((r) => r.id === id)).toMatchObject({ ready: false, missing: ['file', 'preview'], priced_tiers: 1, from_price_satang: 15900 });
    // มีไฟล์ขายแล้ว = พร้อมขาย (ไม่มีตัวอย่างแค่เตือน)
    await db.query(
      `update public.font_details set file_path = $1 || '/00000000-0000-4000-8000-000000000003.ttf' where product_id = $1`, [id],
    );
    const ready = (await call('GET', '/admin/fonts?q=manager%20fixture&filter=ready', adminToken)).body!.data as { items: Row[] };
    expect(ready.items.map((r) => r.id)).toEqual([id]);
    // ฟอนต์ไม่โผล่ในรายการสินค้าทั่วไปแล้ว
    const products = (await call('GET', '/admin/products?q=manager-fixture', adminToken)).body!.data as unknown[];
    expect(products).toHaveLength(0);
    await db.query(`update public.products set status = 'archived' where slug like 'manager-fixture%'`);

    // เพิ่มเครือ/หมวดหมู่ไม่ต้องกรอก slug: สร้างจากชื่อ · ชื่อไทยล้วน = cat-สุ่ม · แก้แล้วปล่อยว่าง = คง slug เดิม
    // ส่งแบบเดียวกับฟอร์มกลาง (resource-form.tsx): ช่องที่ปล่อยว่างมาเป็น null ทั้งหมด → ต้องบันทึกได้ ใช้ค่าเริ่มต้นแทน
    const blank = { slug: null, icon: null, image_path: null, sort: null, discount_percent: null, color: null, invoice_item: null, active: true, featured: false };
    const famEn = await call('POST', '/admin/r/categories', adminToken, { ...blank, name: 'Auto Family Fixture', kind: 'font' });
    expect(famEn.status, JSON.stringify(famEn.body)).toBeLessThan(300);
    expect((await db.query(`select sort, discount_percent from public.categories where slug = 'auto-family-fixture'`)).rows).toEqual([{ sort: 0, discount_percent: 0 }]);
    const famTh = await call('POST', '/admin/r/categories', adminToken, { name: 'เครืออัตโนมัติ', kind: 'font', slug: '' });
    expect(famTh.status).toBeLessThan(300);
    const slugOf = async (cid: string) =>
      (await db.query<{ slug: string }>(`select slug from public.categories where id = $1`, [cid])).rows[0]!.slug;
    const enId = (famEn.body!.data as { id: string }).id;
    expect(await slugOf(enId)).toBe('auto-family-fixture');
    expect(await slugOf((famTh.body!.data as { id: string }).id)).toMatch(/^cat-[0-9a-f]{6}$/);
    expect((await call('PATCH', `/admin/r/categories/${enId}`, adminToken, { name: 'Renamed', kind: 'font', slug: '' })).status).toBeLessThan(300);
    expect(await slugOf(enId)).toBe('auto-family-fixture');
    expect((await call('POST', '/admin/r/categories', adminToken, { name: 'x', kind: 'font', slug: 'Bad Slug' })).status).toBe(400);
  });

  // หน้าเครือฟอนต์ /admin/r/font_families = หมวดชนิดฟอนต์เท่านั้น (admin/resources.ts scope)
  it('manages font families only within font categories', async () => {
    const db = await localDb();
    const shop = (await db.query<{ id: string; name: string }>(`select id, name from public.categories where kind <> 'font' limit 1`)).rows[0]!;
    // สร้างจากฟอร์มเครือ (ช่องว่างส่งมาเป็น null) → ได้หมวดชนิดฟอนต์ + slug จากชื่อ
    const made = await call('POST', '/admin/r/font_families', adminToken, {
      name: 'Family Scope Fixture', slug: null, image_path: null, color: null, sort: null, active: true, kind: 'app',
    });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    const id = (made.body!.data as { id: string }).id;
    expect((await db.query(`select kind, slug from public.categories where id = $1`, [id])).rows).toEqual([
      { kind: 'font', slug: 'family-scope-fixture' },
    ]);
    // รายการมีแต่หมวดฟอนต์
    const list = (await call('GET', '/admin/r/font_families?pageSize=100', adminToken)).body!.data as { id: string; kind: string }[];
    expect(list.some((c) => c.id === id)).toBe(true);
    expect(list.every((c) => c.kind === 'font')).toBe(true);
    // หมวดสินค้าทั่วไปเปิด/แก้/ซ่อนผ่านหน้าเครือไม่ได้
    expect((await call('GET', `/admin/r/font_families/${shop.id}`, adminToken)).status).toBe(404);
    expect((await call('PATCH', `/admin/r/font_families/${shop.id}`, adminToken, { name: 'hijack' })).status).toBe(404);
    expect((await call('DELETE', `/admin/r/font_families/${shop.id}`, adminToken)).status).toBeLessThan(500);
    expect((await db.query(`select name, kind, active from public.categories where id = $1`, [shop.id])).rows[0]).toMatchObject({ name: shop.name, active: true });
    await db.query(`update public.categories set active = false where id = $1`, [id]);
  });

  // ราคากลางต่อประเภทใบอนุญาต: ตั้งครั้งเดียว ทุกฟอนต์ใช้ตาม · แก้แล้วเปลี่ยนตามหมด ยกเว้นฟอนต์ที่ "ตั้งราคาเอง" (fonts/font.prices.ts)
  it('applies central tier prices to fonts and follows later changes', async () => {
    const db = await localDb();
    // แยกจากเทสต์อื่น: ฟอนต์ที่มีอยู่แล้วตั้งราคาเองทั้งหมด (ราคากลางจะไม่ไปแตะ)
    await db.query(`update public.font_details set custom_prices = true`);
    const family = (await db.query<{ id: string }>(
      `insert into public.categories (slug, name, kind) values ('fixture-font-central', 'เครือราคากลาง', 'font') returning id`,
    )).rows[0]!.id;
    const base = { category_id: family, status: 'draft' };
    // ยังไม่ตั้งราคากลาง → สร้างแบบใช้ราคากลางไม่ได้
    expect((await call('POST', '/admin/fonts', adminToken, { ...base, name: 'Central None' })).status).toBe(400);

    // ตั้งราคากลางที่หน้า ประเภทใบอนุญาตฟอนต์ (ฟอร์มกลางส่งทั้งแถว)
    const setTier = async (code: string, price: number | null, original: number | null = null) => {
      const t = (await db.query(`select id, name, code, emoji, audience, usage, conditions, devices, rank, recommended, sort, active from public.font_license_tiers where code = $1`, [code])).rows[0] as Record<string, unknown>;
      const res = await call('PATCH', `/admin/r/font_license_tiers/${t.id}`, adminToken, {
        ...t, id: undefined, default_price_satang: price, default_original_satang: original,
      });
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    };
    await setTier('personal', 4900);
    await setTier('commercial', 12900, 19900);

    // ฟอนต์ใหม่ไม่ต้องกรอกราคา: ขายทุกประเภทที่มีราคากลาง · ติ๊กไม่ขาย personal = แพ็กเกจปิดไว้
    const a = (await call('POST', '/admin/fonts', adminToken, { ...base, name: 'Central Alpha', off_tiers: ['personal'] })).body!.data as { id: string };
    const b = (await call('POST', '/admin/fonts', adminToken, {
      ...base, name: 'Central Bundle', custom_prices: true, prices: [{ tier_code: 'commercial', sale_price_satang: 30000 }],
    })).body!.data as { id: string };
    const c = (await call('POST', '/admin/fonts', adminToken, { ...base, name: 'Central Charlie' })).body!.data as { id: string };
    const rows = async (id: string) => (await db.query(
      `select code, active, sale_price_satang, original_price_satang from public.product_variants where product_id = $1 order by sort`, [id],
    )).rows;
    expect(await rows(a.id)).toEqual([
      { code: 'personal', active: false, sale_price_satang: 4900, original_price_satang: null },
      { code: 'commercial', active: true, sale_price_satang: 12900, original_price_satang: 19900 },
    ]);
    expect(await rows(c.id)).toEqual([
      { code: 'personal', active: true, sale_price_satang: 4900, original_price_satang: null },
      { code: 'commercial', active: true, sale_price_satang: 12900, original_price_satang: 19900 },
    ]);

    // แก้ราคากลาง → ทุกฟอนต์ที่ใช้ราคากลางเปลี่ยนตาม (เปิด/ปิดคงเดิม) · ฟอนต์ตั้งราคาเองไม่เปลี่ยน
    await setTier('commercial', 14900);
    await setTier('personal', 5900);
    expect(await rows(a.id)).toEqual([
      { code: 'personal', active: false, sale_price_satang: 5900, original_price_satang: null },
      { code: 'commercial', active: true, sale_price_satang: 14900, original_price_satang: null },
    ]);
    expect((await rows(c.id)).map((r) => (r as { sale_price_satang: number }).sale_price_satang)).toEqual([5900, 14900]);
    expect(await rows(b.id)).toEqual([{ code: 'commercial', active: true, sale_price_satang: 30000, original_price_satang: null }]);

    // หน้าแก้ฟอนต์เห็นราคากลาง + ใช้ราคากลางอยู่ไหม
    const detail = (await call('GET', `/admin/fonts/products/${a.id}`, adminToken)).body!.data as {
      custom_prices: boolean; prices: { tier_code: string; default_price_satang: number | null }[];
    };
    expect(detail.custom_prices).toBe(false);
    expect(detail.prices.find((p) => p.tier_code === 'commercial')?.default_price_satang).toBe(14900);
    // ราคากลางติดลบ/ศูนย์ไม่ได้
    const tierId = (await db.query<{ id: string }>(`select id from public.font_license_tiers where code = 'personal'`)).rows[0]!.id;
    expect((await call('PATCH', `/admin/r/font_license_tiers/${tierId}`, adminToken, { name: 'x', code: 'personal', default_price_satang: 0 })).status).toBe(400);

    // หน้าราคากลาง (/admin/fonts/prices): ตั้งทุกประเภทในหน้าเดียว → ฟอนต์ที่ใช้ราคากลางเปลี่ยนตามทันที
    const central = '/admin/fonts/central/prices';
    expect((await call('GET', central)).status).toBe(401);
    const rowsNow = (await call('GET', central, adminToken)).body!.data as { code: string; default_price_satang: number | null }[];
    expect(rowsNow.find((r) => r.code === 'commercial')?.default_price_satang).toBe(14900);
    expect((await call('PUT', central, adminToken, {
      prices: [{ code: 'commercial', default_price_satang: 10000, default_original_satang: 9000 }],
    })).status).toBe(400);
    expect((await call('PUT', central, adminToken, {
      prices: [{ code: 'nope', default_price_satang: 10000, default_original_satang: null }],
    })).status).toBe(404);
    const bulk = await call('PUT', central, adminToken, {
      prices: [
        { code: 'personal', default_price_satang: 6900, default_original_satang: null },
        { code: 'commercial', default_price_satang: 16900, default_original_satang: 25900 },
      ],
    });
    expect(bulk.status, JSON.stringify(bulk.body)).toBe(200);
    expect(await rows(a.id)).toEqual([
      { code: 'personal', active: false, sale_price_satang: 6900, original_price_satang: null },
      { code: 'commercial', active: true, sale_price_satang: 16900, original_price_satang: 25900 },
    ]);
    expect(await rows(b.id)).toEqual([{ code: 'commercial', active: true, sale_price_satang: 30000, original_price_satang: null }]);

    // คืนค่าให้เทสต์อื่น
    await db.query(`update public.font_license_tiers set default_price_satang = null, default_original_satang = null`);
    await db.query(`update public.products set status = 'archived' where category_id = $1`, [family]);
  });

  it('requires real single fonts in a bundle and keeps the last valid selection when a save fails', async () => {
    const db = await localDb();
    const fixture = await db.query<{ id: string }>(`with family as (
      insert into public.categories (slug, name, kind) values ('fixture-selection', 'ทดสอบชุด', 'font') returning id
    ) insert into public.products (category_id, slug, name, kind, status)
      select family.id, 'fixture-selection-' || n, 'ทดสอบชุด ' || n, 'font', 'draft'
      from family cross join generate_series(1, 5) n returning id`);
    const ids = fixture.rows.map((r) => r.id);
    const [set, first, second, other, archived] = ids as [string, string, string, string, string];
    const path = (id: string) => `/admin/fonts/products/${id}`;
    const save = (id: string, members: string[], sample = 'เดิม') =>
      call('PUT', path(id), adminToken, { is_bundle: true, bundle_font_ids: members, sample_text: sample });
    const details = async () => (await call('GET', path(set), adminToken)).body!.data;
    await db.query("update public.products set status = 'archived' where id = $1", [archived]);
    const nonFont = (await db.query<{ id: string }>("select id from public.products where kind <> 'font' limit 1")).rows[0]!.id;
    expect((await save(set, [])).status).toBe(400);
    expect(await details()).toMatchObject({ is_bundle: false, bundle_font_ids: [] });
    expect((await save(other, [first])).status).toBe(200);
    expect((await save(first, [second])).status).toBe(400);
    expect((await save(set, [first, first, second])).status).toBe(200);
    const stock = async () => {
      const response = await call('GET', '/admin/fonts?q=fixture-selection&filter=bundle', adminToken);
      expect(response.status).toBe(200);
      const data = response.body!.data as { items: { id: string; bundle_count: number; missing: string[] }[] };
      return data.items.find((item) => item.id === set)!;
    };
    expect(await stock()).toMatchObject({ bundle_count: 2, missing: expect.arrayContaining(['file']) });
    const firstFile = `${first}/${crypto.randomUUID()}.ttf`;
    await db.query(`insert into public.font_details (product_id, file_path)
      values ($1, $2), ($3, $4)`, [first, firstFile, second, `${second}/${crypto.randomUUID()}.ttf`]);
    expect((await stock()).missing).not.toContain('file');
    expect(JSON.stringify(await details())).not.toContain(firstFile);
    for (const members of [[], [set], [other], [archived], [nonFont], [crypto.randomUUID()], [first, other]]) {
      expect((await save(set, members, 'ห้ามทับ')).status).toBe(400);
    }
    expect(await details()).toMatchObject({ is_bundle: true, bundle_font_ids: [first, second], sample_text: 'เดิม' });
    // บังคับให้เขียนสมาชิกล้มเหลวหลังเขียนรายละเอียดแล้ว ต้องย้อนทั้งข้อความตัวอย่างและสมาชิก
    await db.exec('alter table public.font_bundle_items add constraint fixture_sort check (sort = 0) not valid');
    try {
      const rejected = await save(set, [second, first], 'ต้องย้อนกลับ');
      expect(rejected.status).toBeGreaterThanOrEqual(400);
      expect(await details()).toMatchObject({ bundle_font_ids: [first, second], sample_text: 'เดิม' });
    } finally {
      await db.exec('alter table public.font_bundle_items drop constraint fixture_sort');
    }
    expect((await save(set, [second, first])).status).toBe(200);
    expect(await details()).toMatchObject({ bundle_font_ids: [second, first] });
    expect((await db.query(`select has_function_privilege('authenticated', 'public.save_font_details(uuid,jsonb,uuid[])', 'execute') as allowed`)).rows)
      .toEqual([{ allowed: false }]);
    expect((await save(set, [second])).status).toBe(200);
    expect(await details()).toMatchObject({ bundle_font_ids: [second] });
    await db.query("update public.products set status = 'archived' where id = $1", [second]);
    expect(await stock()).toMatchObject({ bundle_count: 0, missing: expect.arrayContaining(['bundle_fonts']) });
    expect(await details()).toMatchObject({ is_bundle: true, bundle_font_ids: [] });
    expect((await call('PUT', path(set), adminToken, { is_bundle: false })).status).toBe(200);
    expect(await details()).toMatchObject({ is_bundle: false, bundle_font_ids: [] });
    await db.query("update public.products set status = 'archived' where id = any($1::uuid[])", [ids]);
  });

  // ไฟล์ตัวอย่างฟอนต์: ย่อเป็น .woff2 อัตโนมัติ · ไม่มีตัวอย่าง = สร้างจากไฟล์ขาย (modules/fonts/font-subset.ts)
  it('shrinks font previews to woff2 and builds one from the sale file', async () => {
    const db = await localDb();
    const font = (await db.query<{ id: string }>(`with cat as (
      insert into public.categories (slug, name, kind) values ('fixture-font-subset', 'เครือย่อไฟล์', 'font') returning id
    ) insert into public.products (category_id, slug, name, kind, status)
        select id, 'fixture-font-subset', 'ฟอนต์ย่อไฟล์', 'font', 'archived' from cat returning id`)).rows[0]!.id;
    const ttf = new Uint8Array(readFileSync(join(process.cwd(), 'assets/fonts/Sarabun-Regular.ttf')));
    const upload = async (slot: 'preview' | 'preview_bold' | 'file') => {
      const signed = (await call('POST', `/admin/fonts/products/${font}/upload`, adminToken, { slot, ext: 'ttf' })).body!.data as {
        path: string; token: string; content_type: string;
      };
      const bucket = slot === 'file' ? 'font-files' : 'font-previews';
      expect((await browser().storage.from(bucket).uploadToSignedUrl(signed.path, signed.token, ttf, { contentType: signed.content_type })).error).toBeNull();
      const res = await call('POST', `/admin/fonts/products/${font}/attach`, adminToken, { slot, path: signed.path });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return { path: signed.path, data: res.body!.data as { preview: { before: number; after: number } | null } };
    };
    const details = async () =>
      (await db.query<{ preview_path: string | null; file_path: string | null }>(
        `select preview_path, file_path from public.font_details where product_id = $1`, [font])).rows[0]!;

    // ไฟล์ขายมาก่อน → ได้ตัวอย่าง .woff2 อัตโนมัติ (ไฟล์ขายยังเป็น .ttf เต็ม)
    const sale = await upload('file');
    expect(sale.data.preview!.after).toBeLessThan(sale.data.preview!.before / 2);
    const first = await details();
    expect(first.file_path).toBe(sale.path);
    expect(first.preview_path).toMatch(/\.woff2$/);
    // เปิดผ่าน URL สาธารณะ (แบบเดียวกับหน้าร้าน lib/fonts.ts fontPreviewUrl)
    const publicFile = (path: string) =>
      handleLocalSupabase(new Request(browser().storage.from('font-previews').getPublicUrl(path).data.publicUrl), false);
    const pub = await publicFile(first.preview_path!);
    expect(pub.status).toBe(200);
    expect(detectFontKind(new Uint8Array(await pub.arrayBuffer()))).toBe('woff2');

    // อัปตัวอย่างเอง (.ttf) → ย่อเป็น .woff2 · ไฟล์ .ttf ที่อัปมาและตัวอย่างเก่าถูกลบ
    const own = await upload('preview');
    const second = await details();
    expect(second.preview_path).toMatch(/\.woff2$/);
    expect(second.preview_path).not.toBe(first.preview_path);
    expect((await publicFile(second.preview_path!)).status).toBe(200);
    expect((await publicFile(own.path)).status).toBe(404);
    expect((await publicFile(first.preview_path!)).status).toBe(404);

    // ตัวหนาแยกไฟล์ (ปุ่ม "หนา" ในกล่องทดลองพิมพ์) → ย่อเป็น .woff2 เหมือนกัน · ลบได้ (หน้าร้านซ่อนปุ่ม)
    await upload('preview_bold');
    const admin = async () =>
      (await call('GET', `/admin/fonts/products/${font}`, adminToken)).body!.data as {
        preview_path: string; preview_thin_path: string | null; preview_bold_path: string | null;
      };
    const withBold = await admin();
    expect(withBold.preview_bold_path).toMatch(/\.woff2$/);
    expect(withBold.preview_thin_path).toBeNull();
    expect(withBold.preview_path).toBe(second.preview_path);
    expect((await call('POST', `/admin/fonts/products/${font}/remove-preview`, adminToken, { slot: 'preview_bold' })).status).toBe(200);
    expect((await admin()).preview_bold_path).toBeNull();
    expect((await publicFile(withBold.preview_bold_path!)).status).toBe(404);
  });

  // ปิดขาย (สวิตช์หน้าสต๊อกฟอนต์ → status draft) = ไม่แสดงหน้าเว็บ ไม่มีลิงก์ตรง ใส่ตะกร้า/สั่งซื้อไม่ได้ → ไม่มีส่งไฟล์/ออกใบอนุญาต
  it('hides a font switched off sale everywhere and blocks new orders', async () => {
    const db = await localDb();
    const account = await browser().auth.signUp({ email: 'font-off-buyer@test.local', password: 'font-off-fixture' });
    const user = account.data.user!.id;
    const token = account.data.session!.access_token;
    const family = (await db.query<{ id: string }>(
      `insert into public.categories (slug, name, kind) values ('fixture-font-off', 'เครือปิดขาย', 'font') returning id`,
    )).rows[0]!.id;
    const made = await call('POST', '/admin/fonts', adminToken, {
      name: 'Off Sale Fixture', category_id: family, status: 'active', custom_prices: true,
      prices: [{ tier_code: 'commercial', sale_price_satang: 10000 }],
    });
    const { id, slug } = made.body!.data as { id: string; slug: string };
    const variantId = (await db.query<{ id: string }>(`select id from public.product_variants where product_id = $1`, [id])).rows[0]!.id;
    // รายการสินค้าหน้าร้าน (หน้า /fonts ใช้กติกาเดียวกัน: เฉพาะ status active ← fonts/font.service.ts allCards)
    const listed = async () =>
      ((await call('GET', '/products?kind=font&q=Off%20Sale%20Fixture')).body!.data as { id: string }[]).some((p) => p.id === id);
    try {
      // เปิดขาย: เห็นในหน้าร้าน + เปิดลิงก์ตรงได้ + ใส่ตะกร้าได้
      expect(await listed()).toBe(true);
      expect((await call('GET', `/products/${slug}`)).status).toBe(200);
      expect((await call('POST', '/cart', token, { variant_id: variantId })).status).toBeLessThan(300);

      // ปิดขาย (สวิตช์เดียวกับหน้าสต๊อก)
      expect((await call('PATCH', `/admin/products/${id}/status`, adminToken, { status: 'draft' })).status).toBe(200);
      expect(await listed()).toBe(false);
      expect((await call('GET', `/products/${slug}`)).status).toBe(404);
      // ใส่ตะกร้าใหม่ไม่ได้ · ที่ค้างในตะกร้าก่อนปิด สั่งซื้อไม่ผ่าน → ไม่มีใบอนุญาตออก
      expect((await call('POST', '/cart', token, { variant_id: variantId })).status).toBe(409);
      expect((await call('POST', `/admin/customers/${user}/balance`, adminToken, { set_satang: 100000, expected_satang: 0 })).status).toBeLessThan(300);
      const order = await call('POST', '/orders', token, {
        payment_method: 'wallet', email: 'font-off-buyer@test.local', accept_terms: true, idempotency_key: crypto.randomUUID(),
      });
      expect(order.status, JSON.stringify(order.body)).toBe(409);
      expect((await db.query(`select count(*)::int as n from public.font_licenses where product_id = $1`, [id])).rows[0]).toEqual({ n: 0 });
    } finally {
      await db.query(`update public.products set status = 'archived' where id = $1`, [id]);
    }
  });

  // โปรร้านฟอนต์: จับคู่/ซื้อครบ N ฟอนต์ ราคาพิเศษ คิดในฐานข้อมูล (migration 20270112000000_font_deals.sql)
  it('applies the best font deal and delivers the individual fonts and bundle after payment', async () => {
    const db = await localDb();
    const account = await browser().auth.signUp({ email: 'font-deal-buyer@test.local', password: 'font-deal-fixture' });
    const user = account.data.user!.id;
    const token = account.data.session!.access_token;
    const ids = await db.query<{ code: string; id: string }>(`with cat as (
      insert into public.categories (slug, name, kind) values ('fixture-font-deal', 'เครือโปร', 'font') returning id
    ), fonts as (
      insert into public.products (category_id, slug, name, kind, status)
        select cat.id, 'fixture-font-deal-' || n, 'ฟอนต์โปร ' || n, 'font', 'active' from cat, generate_series(1, 4) n
      returning id, slug
    ), details as (
      insert into public.font_details (product_id, is_bundle, file_path)
        select id, slug = 'fixture-font-deal-4',
          case when slug <> 'fixture-font-deal-4' then id || '/' || gen_random_uuid() || '.ttf' end
        from fonts
    ), members as (
      insert into public.font_bundle_items (bundle_id, font_id, sort)
        select b.id, f.id, row_number() over (order by f.slug) from fonts b cross join fonts f
        where b.slug = 'fixture-font-deal-4' and f.slug in ('fixture-font-deal-1', 'fixture-font-deal-2')
    ), variants as (
      insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode)
        select f.id, x.code, x.code, x.price, 'manual'::public.delivery_mode
          from fonts f join (values
            ('fixture-font-deal-1', 'commercial', 15000), ('fixture-font-deal-2', 'commercial', 12000),
            ('fixture-font-deal-3', 'commercial', 9000), ('fixture-font-deal-1', 'personal', 5000),
            ('fixture-font-deal-4', 'commercial', 30000)
          ) as x(slug, code, price) on x.slug = f.slug
      returning id, code, product_id
    ) select v.code || ':' || f.slug as code, v.id from variants v join fonts f on f.id = v.product_id`);
    const variant = new Map(ids.rows.map((r) => [r.code, r.id]));
    const deals = await db.query<{ id: string }>(`insert into public.font_deals (title, qty, tier_code, deal_price_satang, discount_percent) values
      ('จับคู่ 2 ฟอนต์ 199.-', 2, 'commercial', 19900, null),
      ('ซื้อ 3 ฟอนต์ ลด 20%', 3, 'commercial', null, 20),
      ('ปิดอยู่', 2, 'commercial', 100, null) returning id`);
    await db.query(`update public.font_deals set active = false where title = 'ปิดอยู่'`);
    try {
      const add = async (key: string) =>
        expect((await call('POST', '/cart', token, { variant_id: variant.get(key) })).status).toBeLessThan(300);
      // 2 ฟอนต์ Commercial → จับคู่ 150+120 = 270 → 199 (ลด 71 บาท) · โปรที่ปิดไม่ถูกใช้
      await add('commercial:fixture-font-deal-1');
      await add('commercial:fixture-font-deal-2');
      let cart = (await call('GET', '/cart', token)).body!.data as { font_deal: { discount_satang: number; applied: { title: string }[] } | null };
      expect(cart.font_deal).toMatchObject({ discount_satang: 7100, applied: [{ title: 'จับคู่ 2 ฟอนต์ 199.-' }] });
      // + ฟอนต์ที่ 3 → ซื้อ 3 ลด 20% (72 บาท) ดีกว่าจับคู่ (71 บาท) · สิทธิ์อื่น (Personal) และชุดฟอนต์ไม่นับ
      await add('commercial:fixture-font-deal-3');
      await add('personal:fixture-font-deal-1');
      await add('commercial:fixture-font-deal-4');
      cart = (await call('GET', '/cart', token)).body!.data as typeof cart;
      expect(cart.font_deal).toMatchObject({ discount_satang: 7200, applied: [{ title: 'ซื้อ 3 ฟอนต์ ลด 20%' }] });

      // สั่งซื้อจริง: ยอด = 150+120+90+50+300 − 72 = 638 บาท (place_order คิดเอง ไม่เชื่อหน้าเว็บ)
      expect((await call('POST', `/admin/customers/${user}/balance`, adminToken, { set_satang: 100000, expected_satang: 0 })).status).toBeLessThan(300);
      const order = await call('POST', '/orders', token, {
        payment_method: 'wallet', email: 'font-deal-buyer@test.local', accept_terms: true, idempotency_key: crypto.randomUUID(),
      });
      expect(order.status, JSON.stringify(order.body)).toBeLessThan(300);
      const orderId = (order.body!.data as { order_id: string }).order_id;
      const placed = (await db.query(`select status, subtotal_satang::int, discount_satang::int, amount_satang::int, font_deal_satang::int
        from public.orders where id = $1`, [orderId])).rows[0];
      expect(placed).toEqual({ status: 'delivered', subtotal_satang: 71000, discount_satang: 7200, amount_satang: 63800, font_deal_satang: 7200 });
      // สิทธิ์เดี่ยว 4 ใบ + สิทธิ์ในชุด 2 ใบ ต้องส่งครบและไม่มีรายการตกค้างในคิวส่งมอบ
      const licenses = await db.query(`select count(*)::int as total, count(bundle_id)::int as bundled
        from public.font_licenses where order_id = $1`, [orderId]);
      expect(licenses.rows[0]).toEqual({ total: 6, bundled: 2 });
    } finally {
      await db.query(`update public.products set status = 'archived' where slug like 'fixture-font-deal-%'`);
      await db.query(`update public.font_deals set active = false where id = any($1::uuid[])`, [deals.rows.map((d) => d.id)]);
    }
  });

  // แบนเนอร์โปรร้านฟอนต์ (migration 20270113000000_font_banners.sql): ราคา/ประหยัด คิดจากแพ็กเกจจริงที่ API
  it('font promo banners price a bundle against buying its fonts one by one', async () => {
    const db = await localDb();
    const { channelService } = await import('../../modules/channels/channel.service');
    const { fontService } = await import('../../modules/fonts/font.service');
    const { invalidate } = await import('../../shared/cache/cache');
    // เทสต์นี้ไม่แตะค่าตั้งช่องทาง (เทสต์ channels ต้องการค่าเริ่มต้น "ฟอนต์ปิด") → ข้ามการตรวจช่องทาง
    const assertOn = vi.spyOn(channelService, 'assertOn').mockResolvedValue(undefined as never);
    await db.query(`with cat as (
      insert into public.categories (slug, name, kind) values ('fixture-font-banner', 'เครือแบนเนอร์', 'font') returning id
    ), fonts as (
      insert into public.products (category_id, slug, name, kind, status)
        select cat.id, 'fixture-font-banner-' || n, 'ฟอนต์แบนเนอร์ ' || n, 'font', 'active' from cat, generate_series(1, 3) n
      returning id, slug
    ), details as (
      insert into public.font_details (product_id, is_bundle, preview_path)
        select id, slug = 'fixture-font-banner-3', case when slug = 'fixture-font-banner-1' then '00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002.woff2' end from fonts
      returning product_id
    ), items as (
      insert into public.font_bundle_items (bundle_id, font_id, sort)
        select b.id, f.id, row_number() over (order by f.slug) from fonts b, fonts f
         where b.slug = 'fixture-font-banner-3' and f.slug <> b.slug
      returning bundle_id
    ) insert into public.product_variants (product_id, code, name, sale_price_satang, original_price_satang, delivery_mode)
        select f.id, x.code, x.code, x.price, x.original, 'manual'::public.delivery_mode
          from fonts f join (values
            ('fixture-font-banner-1', 'commercial', 59900, null::bigint), ('fixture-font-banner-2', 'commercial', 49900, null),
            ('fixture-font-banner-3', 'commercial', 69900, null), ('fixture-font-banner-3', 'personal', 29900, null),
            ('fixture-font-banner-1', 'personal', 19900, 29900)
          ) as x(slug, code, price, original) on x.slug = f.slug
         where (select count(*) from details) + (select count(*) from items) > 0`);
    await db.query(`insert into public.font_banners (title, product_slug, tier_code, color, sort) values
      ('เซต 2 ฟอนต์ 699.-', 'fixture-font-banner-3', 'commercial', 'peach', -100),
      ('ฟอนต์เดี่ยวลดราคา', 'fixture-font-banner-1', 'personal', 'mint', -99),
      ('สินค้าไม่มีจริง', 'fixture-no-such-font', null, 'sky', -98),
      ('ปิดอยู่', 'fixture-font-banner-1', null, 'pink', -97)`);
    await db.query(`update public.font_banners set active = false where title = 'ปิดอยู่'`);
    await invalidate('catalog:v1:*');
    try {
      const mine = (await fontService.home()).banners.filter((b) => b.font.slug.startsWith('fixture-font-banner-'));
      // แบนเนอร์ที่สินค้าไม่มีจริง/ปิดอยู่ ไม่แสดง
      expect(mine.map((b) => b.title)).toEqual(['เซต 2 ฟอนต์ 699.-', 'ฟอนต์เดี่ยวลดราคา']);
      // ชุด: ราคาเต็ม = 599 + 499 (ซื้อแยก สิทธิ์เดียวกัน) → ประหยัด 399 · หัวข้อใช้ไฟล์ตัวอย่างของฟอนต์ตัวแรกในชุด
      expect(mine[0]).toMatchObject({
        price_satang: 69900, original_satang: 109800, saving_satang: 39900,
        font: { is_bundle: true, bundle_count: 2 }, preview_path: '00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002.woff2', color: 'peach',
      });
      // ฟอนต์เดี่ยว: ใช้ราคาเต็มของแพ็กเกจสิทธิ์ที่เลือก
      expect(mine[1]).toMatchObject({ price_satang: 19900, original_satang: 29900, saving_satang: 10000, font: { is_bundle: false } });
    } finally {
      assertOn.mockRestore();
      await db.query(`update public.products set status = 'archived' where slug like 'fixture-font-banner-%'`);
      await db.query(`update public.font_banners set active = false where product_slug like 'fixture-%'`);
      await invalidate('catalog:v1:*');
    }
  });

  // อัปเกรดสิทธิ์ฟอนต์: จ่ายแค่ส่วนต่าง (คิดในฐานข้อมูล) → ใบใหม่ + ใบเดิมเป็น upgraded (migration 20270110000000)
  it('upgrades a font license for the price difference only', async () => {
    const db = await localDb();
    const account = await browser().auth.signUp({ email: 'font-upgrade-buyer@test.local', password: 'font-upgrade-fixture' });
    const user = account.data.user!.id;
    const token = account.data.session!.access_token;
    const other = await browser().auth.signUp({ email: 'font-upgrade-other@test.local', password: 'font-upgrade-fixture' });
    const ids = await db.query<{ font: string; personal: string; commercial: string; company: string; order_id: string }>(`with cat as (
      insert into public.categories (slug, name, kind) values ('fixture-font-upgrade', 'เครืออัปเกรด', 'font') returning id
    ), font as (
      insert into public.products (category_id, slug, name, kind, status)
        select id, 'fixture-font-upgrade', 'ฟอนต์อัปเกรด', 'font', 'active' from cat returning id
    ), details as (
      insert into public.font_details (product_id, file_path)
        select id, id::text || '/' || gen_random_uuid()::text || '.ttf' from font returning product_id
    ), variants as (
      insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode)
        select id, x.code, x.code, x.price, 'manual'::public.delivery_mode
          from font cross join (values ('personal', 5000), ('commercial', 15000), ('company', 30000)) as x(code, price)
      returning id, code, sale_price_satang
    ), purchase as (
      insert into public.orders(user_id, email, subtotal_satang, amount_satang, payment_method, status, paid_at)
        values ($1, 'font-upgrade-buyer@test.local', 5000, 5000, 'wallet', 'processing', now()) returning id
    ), lines as (
      insert into public.order_items(order_id, variant_id, unit_price_satang, delivery_mode_snapshot)
        select purchase.id, variants.id, variants.sale_price_satang, 'manual' from purchase cross join variants
         where variants.code = 'personal' returning order_id
    ) select (select id from font) as font,
        (select id from variants where code = 'personal') as personal,
        (select id from variants where code = 'commercial') as commercial,
        (select id from variants where code = 'company') as company,
        (select order_id from lines) as order_id, (select count(*) from details) as _`, [user]);
    const { personal, commercial, company } = ids.rows[0]!;
    try {
      const mine = (await call('GET', '/fonts/licenses', token)).body!.data as { id: string; license_no: string; verify_token: string }[];
      expect(mine).toHaveLength(1);
      const old = mine[0]!;

      // ตัวเลือกอัปเกรด: เฉพาะสิทธิ์ที่สูงกว่า + ราคาส่วนต่าง · คนอื่นดูไม่ได้
      const options = await call('GET', `/fonts/licenses/${old.id}/upgrades`, token);
      expect(options.body?.data).toEqual([
        expect.objectContaining({ variant_id: commercial, upgrade_satang: 10000 }),
        expect.objectContaining({ variant_id: company, upgrade_satang: 25000 }),
      ]);
      expect((await call('GET', `/fonts/licenses/${old.id}/upgrades`, other.data.session!.access_token)).status).toBe(404);

      // ใส่ตะกร้า: สิทธิ์เท่าเดิม/ต่ำกว่า ไม่ได้ · ใบของคนอื่น ไม่ได้ · ไม่เข้าระบบ ไม่ได้
      expect((await call('POST', '/cart', token, { variant_id: personal, upgrade_license_id: old.id })).body?.error?.code).toBe('font_upgrade_lower');
      expect((await call('POST', '/cart', other.data.session!.access_token, { variant_id: commercial, upgrade_license_id: old.id })).body?.error?.code).toBe('font_upgrade_invalid');
      expect((await call('POST', '/cart', undefined, { variant_id: commercial, upgrade_license_id: old.id }, { 'X-Cart-Token': crypto.randomUUID() })).status).toBe(401);

      // ตะกร้าแสดงราคาส่วนต่าง · จำนวนล็อกที่ 1
      const added = await call('POST', '/cart', token, { variant_id: commercial, upgrade_license_id: old.id, quantity: 5 });
      expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
      const cart = added.body!.data as { subtotal_satang: number; lines: { id: string; quantity: number; upgrade_license_no: string }[] };
      expect(cart.subtotal_satang).toBe(10000);
      expect(cart.lines).toEqual([expect.objectContaining({ quantity: 1, upgrade_license_no: old.license_no })]);
      expect((await call('PATCH', '/cart', token, { item_id: cart.lines[0]!.id, quantity: 2 })).status).toBe(400);

      // จ่ายด้วยกระเป๋าเงิน → ยอดคำสั่งซื้อ = ส่วนต่าง (ราคาคิดในฐานข้อมูล)
      expect((await call('POST', `/admin/customers/${user}/balance`, adminToken, { set_satang: 50000, expected_satang: 0 })).status).toBeLessThan(300);
      const order = await call('POST', '/orders', token, {
        payment_method: 'wallet', email: 'font-upgrade-buyer@test.local', accept_terms: true, idempotency_key: crypto.randomUUID(),
      });
      expect(order.status, JSON.stringify(order.body)).toBeLessThan(300);
      expect((order.body!.data as { amount_satang: number }).amount_satang).toBe(10000);

      // ใบใหม่ (ยอดสะสม 150 บาท) + ใบเดิมเป็น upgraded ชี้ไปใบใหม่ · ใบเดิมโหลดไฟล์ไม่ได้
      const after = (await call('GET', '/fonts/licenses', token)).body!.data as { id: string; license_no: string; status: string; tier_code: string; upgraded_to_no: string | null }[];
      const fresh = after.find((l) => l.id !== old.id)!;
      expect(fresh).toMatchObject({ status: 'active', tier_code: 'commercial' });
      expect(after.find((l) => l.id === old.id)).toMatchObject({ status: 'upgraded', upgraded_to_no: fresh.license_no });
      expect((await db.query(`select paid_satang::int, upgraded_from from public.font_licenses where id = $1`, [fresh.id])).rows)
        .toEqual([{ paid_satang: 15000, upgraded_from: old.id }]);
      expect((await call('GET', `/fonts/verify/${old.verify_token}`)).body?.data).toMatchObject({ status: 'upgraded' });
      expect((await call('GET', `/fonts/licenses/${old.id}/download`, token)).status).toBe(422);
      // อัปเกรดต่อจากใบใหม่: ส่วนต่าง = 300 − 150 บาท · ใบเดิมอัปเกรดซ้ำไม่ได้
      expect((await call('GET', `/fonts/licenses/${fresh.id}/upgrades`, token)).body?.data).toEqual([
        expect.objectContaining({ variant_id: company, upgrade_satang: 15000 }),
      ]);
      expect((await call('GET', `/fonts/licenses/${old.id}/upgrades`, token)).body?.data).toEqual([]);
    } finally {
      await db.query(`update public.products set status = 'archived' where slug = 'fixture-font-upgrade'`);
    }
  });
});

beforeAll(async () => {
  await useMemoryDb();
  const { data, error } = await browser().auth.signInWithPassword({
    email: 'admin@test.local',
    password: 'admin-pass-1234',
  });
  if (error) throw error;
  adminToken = data.session!.access_token;
  const settings = (
    await call('GET', '/admin/settings/payment_info', adminToken)
  ).body!.data as Record<string, unknown>;
  await call('PUT', '/admin/settings/payment_info', adminToken, {
    ...settings,
    accounts: [
      {
        bank: 'kbank',
        account_name: 'Fixture Company',
        account_no: FIXTURE_BANK,
        enabled: true,
        note: '',
      },
    ],
  });
}, 60_000);

describe('local supabase', () => {
  it('reserves home sticker checks without starving older jobs or reclaiming active leases', async () => {
    const pg = await localDb();
    await pg.transaction(async tx => {
      await tx.exec(`
        insert into line_sticker_price_checks(product_code, next_at)
        select n::text, now() - interval '1 day' from generate_series(1, 30) n;
        insert into line_sticker_price_checks(product_code, status, coins, checked_at, next_at)
        select n::text, 'confirmed', 50, now() - interval '30 minutes', now() + interval '25 minutes'
        from generate_series(101, 120) n;
        update line_sticker_price_checks set lease = gen_random_uuid() where product_code = '101';
        update line_sticker_price_checks set checked_at = now() where product_code = '102';
      `);
      const claim = () => tx.query<{ product_code: string }>(
        'select product_code from claim_line_home_price_checks(array(select n::text from generate_series(101,120) n))',
      );
      const first = (await claim()).rows.map(row => Number(row.product_code));
      expect(first).toHaveLength(24);
      expect(first.filter(code => code >= 103)).toHaveLength(18);
      expect(first.filter(code => code <= 30)).toHaveLength(6);
      const second = (await claim()).rows;
      expect(second).toHaveLength(24);
      expect(second.every(row => Number(row.product_code) <= 30 && !first.includes(Number(row.product_code)))).toBe(true);
      await tx.rollback();
    });
  });

  it('publishes scoped site updates, tracks member reads, and deduplicates restock transitions', async () => {
    const publicUpdate = await call(
      'POST',
      '/admin/r/site_updates',
      adminToken,
      {
        kind: 'important',
        audience: 'all',
        title: 'ประกาศทดสอบ',
        body: 'ข้อความทดสอบ',
        link: '/products',
        starts_at: null,
        ends_at: null,
        active: true,
      },
    );
    expect(publicUpdate.status).toBe(201);
    const publicId = (publicUpdate.body!.data as { id: string }).id;

    const memberOnly = await call('POST', '/admin/r/site_updates', adminToken, {
      kind: 'update',
      audience: 'members',
      title: 'ข่าวสำหรับสมาชิก',
      body: '',
      link: null,
      starts_at: null,
      ends_at: null,
      active: true,
    });
    expect(memberOnly.status).toBe(201);
    const memberOnlyId = (memberOnly.body!.data as { id: string }).id;

    const future = await call('POST', '/admin/r/site_updates', adminToken, {
      kind: 'update',
      audience: 'all',
      title: 'ข่าวล่วงหน้า',
      body: '',
      link: null,
      starts_at: new Date(Date.now() + 86_400_000).toISOString(),
      ends_at: null,
      active: true,
    });
    expect(future.status).toBe(201);
    const expired = await call('POST', '/admin/r/site_updates', adminToken, {
      kind: 'update',
      audience: 'all',
      title: 'ข่าวหมดอายุ',
      body: '',
      link: null,
      starts_at: null,
      ends_at: new Date(Date.now() - 86_400_000).toISOString(),
      active: true,
    });
    expect(expired.status).toBe(201);

    const guestFeed = await call('GET', '/storefront/updates');
    const guestItems = (
      guestFeed.body!.data as {
        items: { id: string; read_at: string | null }[];
      }
    ).items;
    expect(guestItems.some((item) => item.id === publicId)).toBe(true);
    expect(guestItems.some((item) => item.id === memberOnlyId)).toBe(false);
    expect(
      guestItems.some(
        (item) => item.id === (future.body!.data as { id: string }).id,
      ),
    ).toBe(false);
    expect(
      guestItems.some(
        (item) => item.id === (expired.body!.data as { id: string }).id,
      ),
    ).toBe(false);

    const { data: member, error: signupError } = await browser().auth.signUp({
      email: 'site-updates-member@test.local',
      password: 'site-updates-pass-1234',
    });
    if (signupError) throw signupError;
    const memberToken = member.session!.access_token;
    const memberFeed = await call('GET', '/storefront/updates', memberToken);
    const memberItems = (
      memberFeed.body!.data as {
        items: { id: string; read_at: string | null }[];
      }
    ).items;
    expect(memberItems.some((item) => item.id === memberOnlyId)).toBe(true);

    const marked = await call(
      'POST',
      `/storefront/updates/${publicId}/read`,
      memberToken,
    );
    expect(marked.status).toBe(200);
    const afterRead = await call('GET', '/storefront/updates', memberToken);
    const afterReadItems = (
      afterRead.body!.data as {
        items: { id: string; read_at: string | null }[];
      }
    ).items;
    expect(
      afterReadItems.find((item) => item.id === publicId)?.read_at,
    ).toBeTruthy();
    expect(guestItems.find((item) => item.id === publicId)?.read_at).toBeNull();
    expect(
      (await call('POST', '/storefront/updates/read-all', memberToken)).status,
    ).toBe(200);

    const db = await localDb();
    const {
      rows: [category],
    } = await db.query<{ id: string }>(
      "insert into public.categories (slug, name, kind) values ('site-updates-test', 'Site updates test', 'app') returning id",
    );
    const {
      rows: [product],
    } = await db.query<{ id: string }>(
      "insert into public.products (category_id, slug, name, kind, status) values ($1, 'site-updates-test', 'Site updates test', 'app', 'active') returning id",
      [category!.id],
    );
    const {
      rows: [variant],
    } = await db.query<{ id: string }>(
      "insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode, stock_counter) values ($1, 'test', 'Test package', 100, 'manual', 0) returning id",
      [product!.id],
    );
    const { scanRestockedVariants } =
      await import('../../modules/site-updates');
    expect(await scanRestockedVariants()).toEqual({ created: 0 });

    await db.query(
      'update public.product_variants set stock_counter = 1 where id = $1',
      [variant!.id],
    );
    expect(await scanRestockedVariants()).toEqual({ created: 1 });
    expect(await scanRestockedVariants()).toEqual({ created: 0 });
    await db.query(
      'update public.product_variants set stock_counter = 0 where id = $1',
      [variant!.id],
    );
    expect(await scanRestockedVariants()).toEqual({ created: 0 });
    await db.query(
      'update public.product_variants set stock_counter = 1 where id = $1',
      [variant!.id],
    );
    expect(await scanRestockedVariants()).toEqual({ created: 1 });
    const finalMemberFeed = await call(
      'GET',
      '/storefront/updates',
      memberToken,
    );
    const finalMemberItems = (
      finalMemberFeed.body!.data as {
        items: { title: string; kind: string }[];
      }
    ).items;
    expect(
      finalMemberItems.filter(
        (item) =>
          item.kind === 'restock' && item.title.includes('Site updates test'),
      ),
    ).toHaveLength(2);
    const finalGuestFeed = await call('GET', '/storefront/updates');
    expect(
      (finalGuestFeed.body!.data as { items: { kind: string }[] }).items.some(
        (item) => item.kind === 'restock',
      ),
    ).toBe(false);
  }, 60_000);

  it('saves OAuth provider toggles as public storefront settings', async () => {
    const saved = await call(
      'PUT',
      '/admin/settings/auth_providers',
      adminToken,
      { google: true, discord: true, facebook: false },
    );
    expect(saved.status).toBe(200);
    expect(saved.body?.data).toEqual({
      google: true,
      discord: true,
      facebook: false,
    });

    try {
      const settings = await call('GET', '/storefront/settings');
      expect(settings.status).toBe(200);
      expect(
        (settings.body?.data as { auth_providers: unknown }).auth_providers,
      ).toEqual({ google: true, discord: true, facebook: false });
    } finally {
      const restored = await call(
        'PUT',
        '/admin/settings/auth_providers',
        adminToken,
        { google: true, discord: false, facebook: false },
      );
      expect(restored.status).toBe(200);
    }
  });

  it('keeps Super Admin permissions when a role grant is missing', async () => {
    const me = await call('GET', '/me', adminToken);
    const admin = me.body?.data as {
      roles: string[];
      permissions: string[];
    };
    expect(admin.roles).toContain('super_admin');

    const { db } = await import('../supabase.service');
    const { error: deleteError } = await db()
      .from('role_permissions')
      .delete()
      .eq('role_code', 'super_admin')
      .eq('permission_code', 'payments.manage');
    if (deleteError) throw deleteError;

    try {
      const refreshed = await call('GET', '/me', adminToken);
      expect(refreshed.status).toBe(200);
      expect(
        (refreshed.body?.data as { permissions: string[] }).permissions,
      ).toContain('payments.manage');
    } finally {
      const { error } = await db().from('role_permissions').upsert({
        role_code: 'super_admin',
        permission_code: 'payments.manage',
      });
      if (error) throw error;
    }
  });

  it('settles FeelFreePay UAT credit once and queues late and mismatched QR payments', async () => {
    const variables = [
      'FEELFREEPAY_UAT_QUERY_URL',
      'FEELFREEPAY_UAT_QUERY_KEY',
      'FEELFREEPAY_UAT_TOKEN',
      'WALLET_TOPUP_QR_ONLY',
    ] as const;
    const prior = variables.map((key) => process.env[key]);
    process.env.FEELFREEPAY_UAT_QUERY_URL =
      'https://api-test.feelfreepay.com/v1/check_status_txn';
    process.env.FEELFREEPAY_UAT_QUERY_KEY = 'fixture-query';
    process.env.FEELFREEPAY_UAT_TOKEN = 'fixture-token';
    delete process.env.WALLET_TOPUP_QR_ONLY;
    const { POST: verify } =
      await import('../../app/api/webhooks/feelfreepay/verify/route');
    const { POST: callback } =
      await import('../../app/api/webhooks/feelfreepay/route');
    const { runCreditWorker } =
      await import('../../modules/wallet/credit-worker');
    const settings = '/admin/settings/payment_info';
    const old = (await call('GET', settings, adminToken)).body!.data as Record<
      string,
      unknown
    >;
    const original = globalThis.fetch;
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=',
      'base64',
    );
    const entries = new Map<
      string,
      { owner: string; status: string; amount: number }
    >();
    const mock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.hostname !== 'api-test.feelfreepay.com')
          return original(input, init);
        if (url.pathname.endsWith('/qrcode')) {
          const form = init!.body as FormData;
          expect(form.get('token')).toBe('fixture-token');
          entries.set(String(form.get('referenceNo')), {
            owner: String(form.get('merchantDefined1')),
            status: 'G',
            amount: 200,
          });
          return new Response(png);
        }
        const { referenceNo } = JSON.parse(String(init?.body));
        const entry = entries.get(referenceNo);
        if (!entry) return Response.json({ resultCode: '02' });
        return Response.json({
          resultCode: '00',
          txn: {
            referenceNo,
            merchantDefined1: entry.owner,
            ffpReferenceNo: `tx${referenceNo}`,
            amount: entry.amount,
            status: entry.status,
            paymentType: 'Q',
            currencyCode: '764',
          },
        });
      });
    try {
      expect(
        (
          await call('PUT', settings, adminToken, {
            ...old,
            promptpay: true,
            wallet_credit: {
              qr_provider: 'feelfreepay_sandbox',
              receiver_name: 'Fixture Company',
              qr_fee_bps: 100,
            },
          })
        ).status,
      ).toBe(200);
      const user = await browser().auth.signUp({
        email: 'credit-uat@test.local',
        password: 'test-uat-credit-12',
      });
      const token = user.data.session!.access_token;
      const methods = await call('GET', '/wallet/topups/methods', token);
      expect(methods.status).toBe(200);
      expect(methods.body?.data).toMatchObject({
        bank: false,
        promptpay: true,
        truemoney: false,
        gift: false,
      });

      const gift = { gift_url: 'https://gift.truemoney.com/campaign/?v=demoCredit200FixtureGift123' };
      const blocked = await Promise.all([
        call('POST', '/wallet/topups/quote', token, { method: 'bank', amount_satang: 20000 }),
        call('POST', '/wallet/topups/upload', token, { content_type: 'image/png' }),
        call('POST', '/wallet/topups', token, {
          amount_satang: 20000,
          storage_path: `${user.data.user!.id}/topup-1.png`,
        }),
        call('POST', '/wallet/topups/gift/preview', token, gift),
        call('POST', '/wallet/topups/gift', token, gift),
      ]);
      for (const result of blocked) {
        expect(result.status).toBe(403);
        expect(result.body?.error?.code).toBe('feature_disabled');
      }
      const oldMethod = await call('POST', '/wallet/topups/online', token, {
        method: 'truemoney', amount_satang: 20000,
      });
      expect(oldMethod.status).toBe(422);
      expect(oldMethod.body?.error?.code).toBe('topup_method_unavailable');

      const start = async (request_id = crypto.randomUUID()) => {
        const result = await call('POST', '/wallet/topups/online', token, {
          method: 'promptpay',
          amount_satang: 20000,
          request_id,
          expected_fee_satang: 200,
        });
        expect(result.status, JSON.stringify(result.body)).toBe(201);
        return result.body!.data as {
          id: string;
          reference_no: string;
          status: string;
          net_satang: number;
          sandbox: boolean;
        };
      };
      const key = crypto.randomUUID();
      const successful = await start(key);
      expect(successful).toMatchObject({
        status: 'pending',
        sandbox: true,
        net_satang: 19800,
      });
      expect((await start(key)).id).toBe(successful.id);
      const notify = (ref: string) =>
        new Request('https://api.example.test/api/webhooks/feelfreepay', {
          method: 'POST',
          body: JSON.stringify({
            referenceNo: ref,
            ffpReferenceNo: `tx${ref}`,
            amount: 200,
            resultCode: '00',
            currencyCode: '764',
          }),
        });
      expect(
        await (await verify(notify(successful.reference_no))).json(),
      ).toMatchObject({ resultCode: '00' });
      entries.get(successful.reference_no)!.status = 'S';
      expect(
        (
          await Promise.all([
            callback(notify(successful.reference_no)),
            callback(notify(successful.reference_no)),
          ])
        ).map((res) => res.status),
      ).toEqual([200, 200]);
      const mismatch = await start();
      Object.assign(entries.get(mismatch.reference_no)!, {
        amount: 199,
        status: 'S',
      });
      expect((await callback(notify(mismatch.reference_no))).status).toBe(200);
      const late = await start();
      const database = await localDb();
      await database.query(
        "update public.wallet_gateway_topups set expires_at = now() - interval '1 minute' where id = $1",
        [late.id],
      );
      expect(
        await (await verify(notify(late.reference_no))).json(),
      ).toMatchObject({ resultCode: '22' });
      entries.get(late.reference_no)!.status = 'S';
      await runCreditWorker();
      expect(
        (await call('GET', '/admin/wallet/topups/reconcile', adminToken)).body
          ?.data,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: mismatch.id,
            review_reason: 'amount_mismatch',
          }),
          expect.objectContaining({
            id: late.id,
            review_reason: 'payment_time_unknown',
          }),
        ]),
      );
      expect((await call('GET', '/wallet', token)).body?.data).toMatchObject({
        balance_satang: 19800,
      });
      expect(
        (
          await call(
            'POST',
            `/wallet/topups/online/${successful.id}/status`,
            adminToken,
          )
        ).status,
      ).toBe(404);
    } finally {
      mock.mockRestore();
      variables.forEach((key, i) => {
        if (prior[i] === undefined) delete process.env[key];
        else process.env[key] = prior[i];
      });
      await call('PUT', settings, adminToken, old);
    }
  });

  it('previews TrueMoney demo amounts and credits the calculated net once', async () => {
    const route = '/wallet/topups/gift';
    const gift = {
      gift_url:
        'https://gift.truemoney.com/campaign/?v=demoCredit200FixtureGift123',
      expected_fee_satang: 580,
    };
    const email = 'wallet-gift-fixture@test.local';
    const user = await browser().auth.signUp({
      email,
      password: 'fixture-gift-1234',
    });
    expect(user.error).toBeNull();
    const token = user.data.session!.access_token;
    const settingRoute = '/admin/settings/payment_info';
    const before = (await call('GET', settingRoute, adminToken)).body!
      .data as Record<string, unknown>;
    const previousDemo = process.env.WALLET_GIFT_DEMO;
    process.env.WALLET_GIFT_DEMO = 'true';
    try {
      expect((await call('POST', route, token, gift)).status).toBe(403);
      expect(
        (
          await call('PUT', settingRoute, adminToken, {
            ...before,
            wallet_gift: true,
          })
        ).status,
      ).toBe(200);
      expect(
        (await call('GET', '/wallet/topups/methods', token)).body?.data,
      ).toMatchObject({ gift: true });
      expect(
        (
          await call('POST', `${route}/preview`, token, {
            gift_url: 'https://example.test/campaign/?v=FixtureGiftTopup123',
          })
        ).status,
      ).toBe(400);
      for (const demo of ['demoExpired200', 'demoUsed200'])
        expect(
          (
            await call('POST', `${route}/preview`, token, {
              gift_url: `https://gift.truemoney.com/campaign/?v=${demo}`,
            })
          ).status,
        ).toBe(409);
      expect(
        (await call('POST', `${route}/preview`, token, gift)).body?.data,
      ).toMatchObject({
        amount_satang: 20000,
        fee_satang: 580,
        net_satang: 19420,
        status: 'ready',
      });
      expect((await call('GET', '/wallet', token)).body?.data).toMatchObject({
        balance_satang: 0,
      });
      const result = await call('POST', route, token, gift);
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      const id = (result.body!.data as { id: string }).id;
      expect(JSON.stringify(result.body)).not.toContain(gift.gift_url);
      expect((await call('POST', route, token, gift)).status).toBe(409);
      const afterCredit = await call('GET', '/wallet', token);
      expect(afterCredit.body?.data).toMatchObject({ balance_satang: 19420 });
      expect(JSON.stringify(afterCredit.body)).not.toContain(gift.gift_url);
      const database = await localDb();
      const stored = await database.query(
        'select gift_link_enc from public.wallet_topups where id = $1',
        [id],
      );
      expect(JSON.stringify(stored.rows)).not.toContain(gift.gift_url);
      expect(
        (
          await call('PUT', settingRoute, adminToken, {
            ...before,
            wallet_gift: false,
          })
        ).status,
      ).toBe(200);
      expect((await call('POST', `${route}/preview`, token, gift)).status).toBe(
        403,
      );
      expect(
        (
          await database.query(
            'select gift_link_enc from public.wallet_topups where id = $1',
            [id],
          )
        ).rows,
      ).toEqual([{ gift_link_enc: null }]);
    } finally {
      if (previousDemo === undefined) delete process.env.WALLET_GIFT_DEMO;
      else process.env.WALLET_GIFT_DEMO = previousDemo;
      await call('PUT', settingRoute, adminToken, before);
    }
  });

  it('creates and settles FeelFreePay QR checkout using verified provider data', async () => {
    const { env } = await import('../../config/env.validation');
    const { POST: callback } =
      await import('../../app/api/webhooks/feelfreepay/route');
    const { POST: verify } =
      await import('../../app/api/webhooks/feelfreepay/verify/route');
    const config = env();
    const previousUrl = config.API_URL;
    const originalFetch = globalThis.fetch;
    const route = '/admin/payments/feelfreepay';
    const token = 'fixture-merchant-token';
    const queryKey = 'fixture-query-key';
    const ffpReferenceNo = 'ffid00011035275';
    let referenceNo = '';
    let providerStatus = 'G';
    let providerAmount = 99;
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=',
      'base64',
    );
    config.API_URL = 'https://api.example.test';
    const mock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.hostname !== 'api.feelfreepay.com')
          return originalFetch(input, init);
        if (url.pathname === '/ffp/gateway/qrcode') {
          const form = init!.body as FormData;
          expect(form.get('token')).toBe(token);
          expect(form.get('amount')).toBe('99.00');
          expect(form.get('backgroundUrl')).toBe(
            'https://api.example.test/api/webhooks/feelfreepay',
          );
          referenceNo = String(form.get('referenceNo'));
          expect(referenceNo).toMatch(/^8\d{14}$/);
          return new Response(png, {
            headers: { 'Content-Type': 'image/png' },
          });
        }
        expect(url.pathname).toBe('/v1/check_status_txn');
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Basic ${Buffer.from(`${queryKey}:`).toString('base64')}`,
        );
        expect(JSON.parse(String(init?.body))).toEqual({ referenceNo });
        return Response.json({
          resultCode: '00',
          txn: [
            {
              referenceNo,
              ffpReferenceNo,
              amount: providerAmount,
              paymentType: 'Q',
              status: providerStatus,
            },
          ],
        });
      });

    try {
      expect((await call('GET', route)).status).toBe(401);
      expect(
        (await call('PUT', route, adminToken, { enabled: true })).status,
      ).toBe(400);
      const saved = await call('PUT', route, adminToken, {
        enabled: true,
        token,
        query_key: queryKey,
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body?.data).toMatchObject({
        enabled: true,
        has_token: true,
        has_query_key: true,
      });
      expect(JSON.stringify(saved.body)).not.toContain(token);
      expect(JSON.stringify(saved.body)).not.toContain(queryKey);
      expect(
        (await call('GET', '/storefront/settings')).body?.data,
      ).not.toHaveProperty('feelfreepay_credentials');
      const database = await localDb();
      const stored = await database.query(
        "select value from public.store_settings where key = 'feelfreepay_credentials'",
      );
      expect(JSON.stringify(stored.rows)).not.toContain(token);
      expect(JSON.stringify(stored.rows)).not.toContain(queryKey);

      const email = 'feelfreepay-test@test.local';
      const user = await browser().auth.signUp({
        email,
        password: 'checkout-test-123',
      });
      expect(user.error).toBeNull();
      const userToken = user.data.session!.access_token;
      expect(
        (await call('PUT', route, userToken, { enabled: false })).status,
      ).toBe(403);
      const categories = (await call('GET', '/categories')).body!.data as {
        id: string;
      }[];
      expect(
        (
          await call('POST', '/admin/products', adminToken, {
            category_id: categories[0]!.id,
            slug: 'test-feelfreepay',
            name: 'FeelFreePay fixture',
            status: 'active',
            variants: [VARIANT],
          })
        ).status,
      ).toBe(201);
      const product = (await call('GET', '/products/test-feelfreepay')).body!
        .data as { variants: { id: string }[] };
      expect(
        (
          await call('POST', '/cart', userToken, {
            variant_id: product.variants[0]!.id,
          })
        ).status,
      ).toBeLessThan(300);
      const checkout = await call('POST', '/orders', userToken, {
        payment_method: 'promptpay',
        email,
        accept_terms: true,
        idempotency_key: crypto.randomUUID(),
      });
      expect(checkout.status, JSON.stringify(checkout.body)).toBe(201);
      const order = checkout.body!.data as { order_id: string; next: unknown };
      expect(order.next).toMatchObject({
        type: 'qr',
        qr_url: `data:image/png;base64,${png.toString('base64')}`,
      });
      const paused = await call('PUT', route, adminToken, { enabled: false });
      expect(paused.body?.data).toMatchObject({
        enabled: false,
        has_token: true,
        has_query_key: true,
      });
      const keysOnly = await call('PUT', route, adminToken, { token });
      expect(keysOnly.body?.data).toMatchObject({
        enabled: false,
        has_token: true,
        has_query_key: true,
      });
      const { startFeelFreePay } =
        await import('../../modules/payments/feelfreepay.service');
      await expect(
        startFeelFreePay(
          crypto.randomUUID(),
          9900,
          new Date(Date.now() + 60_000),
        ),
      ).resolves.toBeNull();
      const paymentStatus = () =>
        call('GET', `/orders/${order.order_id}/payment-status`);
      const webhook = (amount: number, nextReference = ffpReferenceNo) =>
        new Request('https://api.example.test/api/webhooks/feelfreepay', {
          method: 'POST',
          body: JSON.stringify({
            referenceNo,
            ffpReferenceNo: nextReference,
            amount,
            currencyCode: '764',
            resultCode: '00',
          }),
        });
      expect(await (await verify(webhook(100))).json()).toMatchObject({
        resultCode: '14',
      });
      expect(
        await (await verify(webhook(99, 'other-provider-ref'))).json(),
      ).toMatchObject({ resultCode: '12' });
      expect(await (await verify(webhook(99))).json()).toMatchObject({
        resultCode: '00',
      });
      expect((await callback(webhook(99))).status).toBe(503);
      providerStatus = 'S';
      providerAmount = 100;
      expect((await paymentStatus()).body?.data).toMatchObject({
        status: 'pending',
      });
      providerAmount = 99;
      expect((await callback(webhook(99))).status).toBe(200);
      expect((await callback(webhook(99))).status).toBe(200);
      expect((await paymentStatus()).body?.data).toMatchObject({
        status: 'processing',
        payment: { status: 'successful' },
      });
      expect(await (await verify(webhook(99))).json()).toMatchObject({
        resultCode: '21',
      });
      const resumed = await call('PUT', route, adminToken, { enabled: true });
      expect(resumed.body?.data).toMatchObject({
        enabled: true,
        has_token: true,
        has_query_key: true,
      });
    } finally {
      mock.mockRestore();
      config.API_URL = previousUrl;
      const database = await localDb();
      await database.query(
        "delete from public.store_settings where key = 'feelfreepay_credentials'",
      );
    }
  });

  it('delivers a mixed wallet order with frozen copies and one job per game item', async () => {
    const previous = process.env.GAME_DELIVERY_MOCK;
    process.env.GAME_DELIVERY_MOCK = 'true';
    try {
      const email = 'delivery-form@test.local';
      const { data, error } = await browser().auth.signUp({
        email,
        password: 'delivery-pass-123',
      });
      if (error) throw error;
      const token = data.session!.access_token;
      const categories = (await call('GET', '/categories')).body!.data as {
        id: string;
      }[];
      const appTemplate = {
        fields: [{ key: 'code', label: 'โค้ด', required: true }],
        text: 'โค้ดเดิม {{code}}',
      };
      const created = await call('POST', '/admin/products', adminToken, {
        category_id: categories[0]!.id,
        slug: 'test-delivery-form',
        name: 'แบบฟอร์มส่งมอบ',
        status: 'active',
        variants: [
          {
            ...VARIANT,
            code: 'app',
            delivery_mode: 'inventory',
            delivery_template: appTemplate,
          },
          ...['mock_success', 'mock_slow', 'mock_timeout', 'mock_fail'].map(
            (sku) => ({
              ...VARIANT,
              code: sku,
              delivery_mode: 'provider',
              provider_sku: sku,
              provider_requires_server: true,
            }),
          ),
        ],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const product = (await call('GET', '/products/test-delivery-form')).body!
        .data as { variants: { code: string; id: string }[] };
      const id = (code: string) =>
        product.variants.find((variant) => variant.code === code)!.id;
      const appId = id('app');
      expect(
        (
          await call('POST', '/admin/inventory', adminToken, {
            variant_id: appId,
            rows: [{ fields: {} }],
          })
        ).status,
      ).toBe(400);
      const stock = await call('POST', '/admin/inventory', adminToken, {
        variant_id: appId,
        rows: [
          { fields: { code: '0000123' } },
          { fields: { code: '0000456' } },
        ],
      });
      expect(stock.status, JSON.stringify(stock.body)).toBeLessThan(300);
      const database = await localDb();
      await database.query(
        'update public.product_variants set delivery_template = $2 where id = $1',
        [appId, JSON.stringify({ ...appTemplate, text: 'โค้ดใหม่ {{code}}' })],
      );
      expect(
        (await call('POST', '/cart', token, { variant_id: appId, quantity: 2 }))
          .status,
      ).toBeLessThan(300);
      expect(
        (
          await call('POST', '/cart', token, {
            variant_id: id('mock_success'),
            player_uid: '00012345',
          })
        ).status,
      ).toBe(400);
      for (const sku of [
        'mock_success',
        'mock_slow',
        'mock_timeout',
        'mock_fail',
      ]) {
        const added = await call('POST', '/cart', token, {
          variant_id: id(sku),
          player_uid: '00012345',
          player_server: 'TH-1',
        });
        expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
      }
      await database.query(
        'update public.profiles set balance_satang = 100000 where id = $1',
        [data.user!.id],
      );
      const checkout = await call('POST', '/orders', token, {
        payment_method: 'wallet',
        email,
        accept_terms: true,
        idempotency_key: crypto.randomUUID(),
      });
      expect(checkout.status, JSON.stringify(checkout.body)).toBeLessThan(300);
      const { order_id } = checkout.body!.data as { order_id: string };
      const order = (await call('GET', `/orders/${order_id}`, token)).body!
        .data as {
        status: string;
        items: {
          id: string;
          quantity: number;
          player_uid: string | null;
          player_server: string | null;
        }[];
      };
      expect(order.status).toBe('processing');
      expect(
        order.items
          .filter((item) => item.player_uid)
          .map((item) => [item.player_uid, item.player_server]),
      ).toEqual(Array.from({ length: 4 }, () => ['00012345', 'TH-1']));
      const appItem = order.items.find((item) => item.quantity === 2)!;
      const secret = await call(
        'GET',
        `/order-items/${appItem.id}/delivery`,
        token,
      );
      expect(secret.body?.data).toMatchObject({
        secrets: expect.arrayContaining(['โค้ดเดิม 0000123', 'โค้ดเดิม 0000456']),
        units: expect.arrayContaining([
          {
            version: 1,
            text: 'โค้ดเดิม 0000123',
            fields: [{ label: 'โค้ด', value: '0000123' }],
          },
        ]),
      });
      const stranger = await browser().auth.signUp({
        email: 'delivery-stranger@test.local',
        password: 'stranger-pass-123',
      });
      expect(
        (
          await call(
            'GET',
            `/order-items/${appItem.id}/delivery`,
            stranger.data.session!.access_token,
          )
        ).status,
      ).toBe(404);
      for (let pass = 0; pass < 2; pass++) {
        await database.exec(
          "update public.game_delivery_jobs set available_at = now() where status = 'processing'",
        );
        await Promise.all([runGameDelivery(), runGameDelivery()]);
      }
      const { rows: jobs } = await database.query<{
        sku: string;
        status: string;
        attempts: number;
      }>(
        'select i.provider_sku as sku, j.status, j.attempts from public.game_delivery_jobs j join public.order_items i on i.id = j.order_item_id where i.order_id = $1 order by sku',
        [order_id],
      );
      expect(jobs).toEqual([
        { sku: 'mock_fail', status: 'review', attempts: 1 },
        { sku: 'mock_slow', status: 'succeeded', attempts: 2 },
        { sku: 'mock_success', status: 'succeeded', attempts: 1 },
        { sku: 'mock_timeout', status: 'review', attempts: 3 },
      ]);
      expect((await call('GET', '/admin/game-delivery', token)).status).toBe(
        403,
      );
      await expect(
        database.query(
          "select public.place_order(null, $1, $2::jsonb, 'bank_transfer')",
          [email, JSON.stringify([{ variant_id: appId, quantity: 1 }])],
        ),
      ).rejects.toThrow('delivery_login_required');
      expect(
        (
          await call('POST', '/cart', token, {
            variant_id: id('mock_success'),
            player_uid: '00012345',
            player_server: 'TH-1',
          })
        ).status,
      ).toBeLessThan(300);
      const complete = await call('POST', '/orders', token, {
        payment_method: 'wallet',
        email,
        accept_terms: true,
        idempotency_key: crypto.randomUUID(),
      });
      expect(complete.status, JSON.stringify(complete.body)).toBeLessThan(300);
      const completeId = (complete.body!.data as { order_id: string }).order_id;
      expect(
        (await call('GET', `/orders/${completeId}`, token)).body?.data,
      ).toMatchObject({
        status: 'delivered',
        items: [{ game_delivery: { status: 'succeeded' } }],
      });
    } finally {
      const database = await localDb();
      await database.exec(
        "update public.products set status = 'archived' where slug = 'test-delivery-form'",
      );
      if (previous === undefined) delete process.env.GAME_DELIVERY_MOCK;
      else process.env.GAME_DELIVERY_MOCK = previous;
    }
  });

  it('keeps the wallet available before the gateway table is deployed', async () => {
    const db = await localDb();
    await db.exec(
      'alter table public.wallet_gateway_topups rename to wallet_gateway_topups_fixture',
    );
    resetSchemaCache(db);
    try {
      const result = await call('GET', '/wallet', adminToken);
      expect(result.status).toBe(200);
      expect(result.body?.data).toMatchObject({
        gateway_topups: [],
        balance_satang: expect.any(Number),
      });
    } finally {
      await db.exec(
        'alter table public.wallet_gateway_topups_fixture rename to wallet_gateway_topups',
      );
      resetSchemaCache(db);
    }
  });

  it('credits verified gateway top-ups once and restricts status to the owner', async () => {
    const { data, error } = await browser().auth.signUp({
      email: 'gateway-topup@test.local',
      password: 'gateway-pass-1234',
    });
    if (error) throw error;
    const user = data.user!.id;
    const userToken = data.session!.access_token;
    const db = await localDb();
    for (const method of ['promptpay', 'truemoney'] as const) {
      const {
        rows: [entry],
      } = await db.query<{ id: string }>(
        'insert into public.wallet_gateway_topups (user_id, amount_satang, method) values ($1, 5000, $2) returning id',
        [user, method],
      );
      const id = entry!.id;
      const charge = {
        object: 'charge',
        id: `chrg_test_${method}`,
        livemode: false,
        amount: 5000,
        currency: 'THB',
        status: 'successful',
        paid: true,
        authorize_uri: null,
        failure_code: null,
        failure_message: null,
        expires_at: null,
        metadata: { wallet_topup_id: id },
        source: {
          id: 'src_test',
          type: method === 'truemoney' ? 'truemoney_jumpapp' : method,
          scannable_code: null,
        },
      } as const;
      await expect(
        reconcileWalletCharge({
          ...charge,
          amount: 5001,
          status: 'pending',
          paid: false,
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('wallet_gateway_charge_mismatch'),
      });
      await reconcileWalletCharge({
        ...charge,
        status: 'pending',
        paid: false,
      });
      await Promise.all([
        reconcileWalletCharge(charge),
        reconcileWalletCharge(charge),
      ]);
      const endpoint = `/wallet/topups/online/${id}/status`;
      expect((await call('POST', endpoint, adminToken)).status).toBe(404);
      expect(
        (await call('POST', endpoint, userToken)).body?.data,
      ).toMatchObject({ status: 'approved', method });
    }
    const wallet = await call('GET', '/wallet', userToken);
    expect(wallet.body?.data).toMatchObject({
      balance_satang: 10000,
      transactions: [
        { reason: 'topup', delta_satang: 5000 },
        { reason: 'topup', delta_satang: 5000 },
      ],
    });
  });

  it('answers customer help questions and protects secretary settings and financial previews', async () => {
    const { data, error } = await browser().auth.signUp({
      email: 'secretary-customer@test.local',
      password: 'secretary-pass-1234',
    });
    if (error) throw error;
    const token = data.session!.access_token;
    const message = { message: 'ชำระเงินแล้ว แต่สถานะยังไม่เปลี่ยน' };
    expect(
      (await call('POST', '/secretary/chat', undefined, message)).status,
    ).toBe(401);
    const reply = await call('POST', '/secretary/chat', token, message);
    expect(reply.status).toBe(200);
    expect(reply.body?.data).toMatchObject({
      mode: 'guide',
      answer: expect.any(String),
    });
    expect((await call('GET', '/admin/secretary/work', token)).status).toBe(
      403,
    );
    expect((await call('PUT', '/admin/secretary', token, {})).status).toBe(403);
    const config = {
      name: 'น้องทดลอง',
      provider: 'guide',
      customer_enabled: true,
      customer_ai: false,
    };
    expect(
      (await call('PUT', '/admin/secretary', adminToken, config)).status,
    ).toBe(200);
    expect((await call('GET', '/secretary')).body?.data).toEqual({
      name: config.name,
      enabled: true,
      ai: false,
      external: false,
      user_daily_limit: 10, // ค่าเริ่มต้นเพดาน AI ต่อบัญชีต่อวัน
    });
    // ไม่ต้องผ่าน AAL2 แล้ว (STAFF_REQUIRE_MFA=false ในเทสต์ = super admin ไม่ถูกบังคับ 2FA)
    expect(
      (
        await call('POST', '/admin/secretary/financial', adminToken, {
          confirmed: true,
        })
      ).status,
    ).toBe(200);
    const work = await call('POST', '/admin/secretary/chat', adminToken, {
      message: 'วันนี้มีคิวงานอะไรบ้าง',
    });
    expect(work.body?.data).toMatchObject({
      mode: 'work',
      sources: ['คิวงานหลังบ้าน'],
    });
  });

  it('secretary AI: guide is the default, Gemini needs a cost confirmation, daily quota per account and per store falls back to the guide', async () => {
    // Gemini จำลอง (ดัก fetch เฉพาะโดเมน Google) · fail = ตอบ 500
    const saved = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GEMINI_MODEL: process.env.GEMINI_MODEL,
    };
    process.env.GEMINI_API_KEY = 'test-gemini-key-123456';
    process.env.GEMINI_MODEL = 'gemini-test';
    let geminiCalls = 0;
    let fail = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://generativelanguage.googleapis.com'))
        return realFetch(input, init);
      geminiCalls++;
      if (fail) return new Response('down', { status: 500 });
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'คำตอบจาก AI จำลอง' }] } }],
      });
    }) as typeof fetch;
    const database = await localDb();
    try {
      // ร้านยังไม่เคยตั้งค่า → โหมดคู่มือ ไม่ใช้ AI
      await database.exec(
        "delete from public.store_settings where key = 'secretary'",
      );
      const admin0 = (await call('GET', '/admin/secretary', adminToken)).body!
        .data as {
        config: {
          provider: string;
          customer_ai: boolean;
          paid_confirmed: boolean;
        };
        usage: {
          mine: number;
          user_limit: number;
          store: number;
          store_limit: number;
        };
      };
      expect(admin0.config).toMatchObject({
        provider: 'guide',
        customer_ai: false,
        paid_confirmed: false,
      });
      expect(admin0.usage).toMatchObject({ user_limit: 10, store_limit: 200 });

      const base = {
        name: 'น้องโควตา',
        provider: 'gemini',
        customer_enabled: true,
        customer_ai: true,
        user_daily_limit: 2,
        store_daily_limit: 3,
      };
      // เลือก Gemini โดยไม่ยืนยันค่าใช้จ่าย → ไม่ให้บันทึก
      const noConfirm = await call('PUT', '/admin/secretary', adminToken, base);
      expect(noConfirm.status).toBe(422);
      expect(noConfirm.body?.error?.code).toBe('paid_confirm_required');
      expect(
        (
          await call('PUT', '/admin/secretary', adminToken, {
            ...base,
            paid_confirmed: true,
          })
        ).status,
      ).toBe(200);
      expect((await call('GET', '/secretary')).body?.data).toMatchObject({
        ai: true,
        external: true,
        user_daily_limit: 2,
      });

      const customer = async (email: string) =>
        (await browser().auth.signUp({ email, password: 'quota-pass-1234' }))
          .data.session!.access_token;
      const ask = async (token: string, allowAi = true) =>
        (
          await call('POST', '/secretary/chat', token, {
            message: 'ชำระเงินแล้ว สถานะไม่เปลี่ยน',
            allowAi,
          })
        ).body!.data as {
          mode: string;
          quota?: string;
          remaining?: number;
          unavailable?: boolean;
        };
      const a = await customer('quota-a@test.local');
      const b = await customer('quota-b@test.local');

      // ไม่ติ๊กอนุญาต = ไม่ส่งให้โมเดล ไม่นับโควตา
      expect(await ask(a, false)).toMatchObject({ mode: 'guide' });
      expect(geminiCalls).toBe(0);
      // โมเดลล่ม → ใช้คู่มือ และคืนโควตา
      fail = true;
      expect(await ask(a)).toMatchObject({ mode: 'guide', unavailable: true });
      fail = false;
      // บัญชีละ 2 ครั้ง/วัน
      expect(await ask(a)).toMatchObject({ mode: 'ai', remaining: 1 });
      expect(await ask(a)).toMatchObject({ mode: 'ai', remaining: 0 });
      const callsBefore = geminiCalls;
      expect(await ask(a)).toMatchObject({
        mode: 'guide',
        quota: 'user',
        remaining: 0,
      });
      expect(geminiCalls).toBe(callsBefore); // ครบแล้วไม่ส่งให้โมเดลอีก
      // ทั้งร้าน 3 ครั้ง/วัน: บัญชีอื่นใช้ได้อีก 1 แล้วครบทั้งร้าน
      expect(await ask(b)).toMatchObject({ mode: 'ai', remaining: 1 });
      expect(await ask(b)).toMatchObject({ mode: 'guide', quota: 'store' });

      const admin1 = (await call('GET', '/admin/secretary', adminToken)).body!
        .data as {
        usage: { store: number; store_limit: number };
      };
      expect(admin1.usage).toMatchObject({ store: 3, store_limit: 3 });
      // ไม่เก็บข้อความสนทนา: ตารางมีแค่จำนวนครั้ง
      const { rows: cols } = await database.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'ai_usage' order by column_name",
      );
      expect(cols.map((c) => c.column_name)).toEqual([
        'day',
        'used',
        'user_id',
      ]);
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of Object.entries(saved))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      await database.exec(
        "delete from public.store_settings where key = 'secretary'; delete from public.ai_usage;",
      );
    }
  });

  it('admin sign-in gives a super admin with every permission', async () => {
    const me = await call('GET', '/me', adminToken);
    expect(me.status).toBe(200);
    const data = me.body!.data as { roles: string[]; permissions: string[] };
    expect(data.roles).toContain('super_admin');
    expect(data.permissions.length).toBe(20);
  });

  it('enables the built-in music box on the storefront home page', async () => {
    const response = await call('GET', '/storefront/settings');
    expect(response.status).toBe(200);
    expect(response.body?.data).toMatchObject({
      music: {
        enabled: true,
        source: 'melody',
        pages: 'home',
        instrument: 'musicbox',
        melody: 'lullaby',
        autoplay: false,
      },
    });
  });

  it('allows Super Admin to grant and revoke back-office access by customer code', async () => {
    const { data, error } = await browser().auth.signUp({
      email: 'backoffice@test.local',
      password: 'backoffice-pass-1234',
    });
    if (error) throw error;
    const token = data.session!.access_token;
    const db = await localDb();
    const userId = data.user!.id;
    const {
      rows: [profile],
    } = await db.query<{ customer_code: string }>(
      'select customer_code from public.profiles where id = $1',
      [userId],
    );
    const roleChange = { customer_code: profile!.customer_code, role: 'admin' };

    expect((await call('GET', '/admin/worklist', token)).status).toBe(403);
    await db.query(
      "insert into public.user_roles (user_id, role_code) values ($1, 'staff')",
      [userId],
    );
    expect((await call('GET', '/admin/dashboard', token)).status).toBe(403);

    expect(
      (
        await call('POST', '/admin/staff', adminToken, {
          ...roleChange,
          grant: true,
        })
      ).status,
    ).toBe(200);
    expect((await call('GET', '/admin/worklist', token)).status).toBe(200);
    expect((await call('GET', '/admin/staff', token)).status).toBe(403);

    expect(
      (
        await call('POST', '/admin/staff', adminToken, {
          ...roleChange,
          grant: false,
        })
      ).status,
    ).toBe(200);
    expect((await call('GET', '/admin/worklist', token)).status).toBe(403);
  });

  it('grants a least-privilege secretary role to a registered customer', async () => {
    const { data, error } = await browser().auth.signUp({
      email: 'secretary-role@test.local',
      password: 'secretary-role-pass-1234',
    });
    if (error) throw error;
    const userId = data.user!.id;
    const token = data.session!.access_token;
    const db = await localDb();
    const {
      rows: [profile],
    } = await db.query<{ customer_code: string }>(
      'select customer_code from public.profiles where id = $1',
      [userId],
    );
    const roleChange = {
      customer_code: profile!.customer_code,
      role: 'secretary',
    };

    expect(
      (
        await call('POST', '/admin/staff', adminToken, {
          ...roleChange,
          grant: true,
        })
      ).status,
    ).toBe(200);
    try {
      const me = await call('GET', '/me', token);
      const actor = me.body!.data as {
        roles: string[];
        permissions: string[];
      };
      expect(actor.roles).toContain('secretary');
      expect(actor.permissions).toEqual(
        expect.arrayContaining([
          'orders.manage',
          'customers.read',
          'support.manage',
          'products.manage',
          'inventory.manage',
          'wallet.manage',
          'reports.read',
        ]),
      );
      for (const permission of [
        'payments.manage',
        'customers.manage',
        'reports.financial',
        'staff.manage',
      ])
        expect(actor.permissions).not.toContain(permission);

      expect((await call('GET', '/admin/wallet/topups', token)).status).toBe(
        200,
      );
      expect((await call('GET', '/admin/secretary', token)).status).toBe(200);
      expect(
        (await call('GET', '/admin/payments/slips', token)).status,
      ).toBe(403);
      expect((await call('GET', '/admin/staff', token)).status).toBe(403);
      expect((await call('GET', '/admin/worklist', token)).status).toBe(200);
      expect(
        (
          await call('POST', '/admin/payments/slips/url', token, {
            path: 'not-a-wallet-topup',
          })
        ).status,
      ).toBe(404);
      // เลขาปรับยอดลูกค้าได้ แต่ปรับยอดตัวเองไม่ได้
      const customer = await browser().auth.signUp({
        email: 'secretary-balance@test.local',
        password: 'secretary-customer-1',
      });
      expect(customer.error).toBeNull();
      const setBalance = (id: string) =>
        call('POST', `/admin/customers/${id}/balance`, token, {
          set_satang: 200,
          expected_satang: 0,
          credit: false,
          note: 'fixture secretary wallet permission',
        });
      expect((await setBalance(userId)).body!.error!.code).toBe('self_balance');
      const balance = await setBalance(customer.data.user!.id);
      expect(balance.status, JSON.stringify(balance.body)).toBe(200);
      expect(balance.body?.data).toEqual({ balance_satang: 200 });
    } finally {
      const revoked = await call('POST', '/admin/staff', adminToken, {
        ...roleChange,
        grant: false,
      });
      expect(revoked.status).toBe(200);
    }
  });

  it('every GET endpoint without path params answers without a server error', async () => {
    const { clearWepayCatalogCache } =
      await import('../../modules/game-topup/wepay.client');
    const realFetch = globalThis.fetch;
    vi.stubEnv('WEPAY_API_URL', 'https://wepay.test');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === 'https://wepay.test/comp_export.php?json') {
          return Promise.resolve(Response.json({ data: { gtopup: [] } }));
        }
        return realFetch(input, init);
      });
    clearWepayCatalogCache();
    try {
      const failures: string[] = [];
      for (const r of ROUTES) {
        if (r.method !== 'GET' || r.pattern.includes(':')) continue;
        const res = await call('GET', r.pattern, adminToken);
        if (res.status >= 500)
          failures.push(
            `${r.pattern} → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`,
          );
      }
      expect(failures).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
      clearWepayCatalogCache();
    }
  }, 60_000);

  it('product list puts sold-out products last (still listed)', async () => {
    const { productRepository } = await import('../../modules/products/product.repository');
    const { productListQuery } = await import('../../modules/products/dtos/product.dto');
    const query = productListQuery.parse({ sort: 'popular', pageSize: 50 });
    const before = (await productRepository.list(query)).items;
    expect(before.length).toBeGreaterThan(1);
    const first = before[0]!;
    const db = await localDb();
    await db.query(`update public.products set status = 'out_of_stock' where id = $1`, [first.id]);
    try {
      const after = (await productRepository.list(query)).items;
      // สินค้าหมดยังแสดง แต่อยู่ท้ายรายการ
      expect(after.map((i) => i.id)).toContain(first.id);
      expect(after.at(-1)!.id).toBe(first.id);
    } finally {
      await db.query(`update public.products set status = 'active' where id = $1`, [first.id]);
    }
  });

  it('deal end time per product comes from active promotions on its packages', async () => {
    const { productRepository } = await import('../../modules/products/product.repository');
    const db = await localDb();
    const { rows } = await db.query<{ id: string; product_id: string }>(
      `select id, product_id from public.product_variants where active order by product_id limit 1`,
    );
    const variant = rows[0]!;
    const ends = new Date(Date.now() + 3 * 3600e3).toISOString();
    const past = new Date(Date.now() - 3600e3).toISOString();
    const made = await db.query<{ id: string }>(
      `insert into public.promotions (slug, kind, title, ends_at, active)
       values ('deal-end-test', 'general', 'ทดสอบเวลาจบดีล', $1, true),
              ('deal-end-expired', 'general', 'ดีลหมดเวลาแล้ว', $2, true) returning id`,
      [ends, past],
    );
    try {
      for (const { id } of made.rows)
        await db.query(`insert into public.promotion_items (promotion_id, variant_id) values ($1, $2)`, [id, variant.id]);
      const map = await productRepository.dealEndsByProduct([variant.product_id]);
      // ได้เวลาของโปรที่ยังไม่จบ ไม่ใช่โปรที่หมดเวลาแล้ว
      expect(Date.parse(map[variant.product_id]!)).toBe(Date.parse(ends));
      expect(await productRepository.dealEndsByProduct([])).toEqual({});
    } finally {
      await db.query(`delete from public.promotions where slug in ('deal-end-test', 'deal-end-expired')`);
    }
  });

  it('GET endpoints with params resolve against seeded rows', async () => {
    const products = await call('GET', '/products');
    const list = products.body!.data as { slug: string; id: string }[];
    expect(list.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const path of [
      `/products/${list[0]!.slug}`,
      `/admin/products/${list[0]!.id}`,
      '/admin/r/coupons/meta',
      '/admin/r/coupons',
      '/admin/r/banners',
      '/admin/r/faqs',
      '/admin/settings/store',
    ]) {
      const res = await call('GET', path, adminToken);
      if (res.status >= 400)
        failures.push(
          `${path} → ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`,
        );
    }
    expect(failures).toEqual([]);
  });

  it('customer: sign up → cart → checkout → slip → admin approves', async () => {
    const b = browser();
    const signUp = await b.auth.signUp({
      email: 'buyer@test.local',
      password: 'buyer-pass-1',
      options: { data: { display_name: 'Buyer' } },
    });
    expect(signUp.error).toBeNull();
    const token = signUp.data.session!.access_token;

    const detail = await call(
      'GET',
      `/products/${((await call('GET', '/products')).body!.data as { slug: string }[])[0]!.slug}`,
    );
    const product = detail.body!.data as {
      variants: { id: string; available: number | null }[];
      requires_uid: boolean;
    };
    const variant = product.variants[0]!;
    const add = await call('POST', '/cart', token, {
      variant_id: variant.id,
      quantity: 1,
      ...(product.requires_uid ? { player_uid: '123456789' } : {}),
    });
    expect(add.status, JSON.stringify(add.body)).toBeLessThan(300);

    const order = await call('POST', '/orders', token, {
      payment_method: 'bank_transfer',
      email: 'buyer@test.local',
      accept_terms: true,
      idempotency_key: crypto.randomUUID(),
    });
    expect(order.status, JSON.stringify(order.body)).toBeLessThan(300);
    const created = order.body!.data as Record<string, unknown>;
    const mine = await call('GET', '/orders', token);
    const orders = mine.body!.data as { id: string; payment_id?: string }[];
    expect(orders.length).toBe(1);
    const view = await call('GET', `/orders/${orders[0]!.id}`, token);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    const o = view.body!.data as {
      amount_satang: number;
      payments?: { id: string }[];
      payment?: { id: string };
    };
    const paymentId =
      (created.payment_id as string | undefined) ??
      o.payment?.id ??
      o.payments?.[0]?.id;
    expect(paymentId, JSON.stringify({ created, o })).toBeTruthy();

    // slip: API signs an upload URL, the browser uploads straight to storage, then submits
    const up = await call('POST', '/payments/slips/upload', token, {
      payment_id: paymentId,
      content_type: 'image/png',
    });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const { path, token: uploadToken } = up.body!.data as {
      path: string;
      token: string;
    };
    const png = new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], {
      type: 'image/png',
    });
    const uploaded = await b.storage
      .from('payment-slips')
      .uploadToSignedUrl(path, uploadToken, png, { contentType: 'image/png' });
    expect(uploaded.error).toBeNull();
    const submit = await call('POST', '/payments/slips', token, {
      payment_id: paymentId,
      storage_path: path,
      declared_amount_satang: o.amount_satang,
    });
    expect(submit.status, JSON.stringify(submit.body)).toBe(201);

    // admin sees it in the queue, opens the image, approves
    const queue = await call('GET', '/admin/payments/slips', adminToken);
    const slips = queue.body!.data as { id: string; storage_path: string }[];
    expect(slips.length).toBe(1);
    const signed = await call('POST', '/admin/payments/slips/url', adminToken, {
      path: slips[0]!.storage_path,
    });
    const signedUrl = signed.body!.data as {
      url?: string;
      signed_url?: string;
      signedUrl?: string;
    };
    const href = String(
      signedUrl.url ?? signedUrl.signed_url ?? signedUrl.signedUrl ?? signedUrl,
    );
    const img = await handleLocalSupabase(new Request(href), false);
    expect(img.status).toBe(200);
    expect((await img.arrayBuffer()).byteLength).toBe(7);
    const review = await call(
      'POST',
      '/admin/payments/slips/review',
      adminToken,
      { slip_id: slips[0]!.id, decision: 'approve' },
    );
    expect(review.status, JSON.stringify(review.body)).toBeLessThan(300);
    const after = await call('GET', `/orders/${orders[0]!.id}`, token);
    expect((after.body!.data as { status: string }).status).not.toBe('pending');
  });

  it('admin writes: FAQ, store settings, new product with a variant, archive', async () => {
    const faq = await call('POST', '/admin/r/faqs', adminToken, {
      question: 'ทดสอบ?',
      answer: 'ได้',
    });
    expect(faq.status, JSON.stringify(faq.body)).toBe(201);
    const faqId = (faq.body!.data as { id: string }).id;
    const edit = await call('PATCH', `/admin/r/faqs/${faqId}`, adminToken, {
      question: 'แก้แล้ว?',
      answer: 'ได้',
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(
      (await call('DELETE', `/admin/r/faqs/${faqId}`, adminToken)).status,
    ).toBe(204);

    const store = await call('PUT', '/admin/settings/store', adminToken, {
      name: 'ร้านทดสอบ',
      tagline: 'tag',
      logo_path: null,
      favicon_path: null,
    });
    expect(store.status, JSON.stringify(store.body)).toBe(200);
    const pub = await call('GET', '/storefront/settings');
    expect(JSON.stringify(pub.body)).toContain('ร้านทดสอบ');

    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
    }[];
    const created = await call('POST', '/admin/products', adminToken, {
      category_id: cats[0]!.id,
      slug: 'test-product',
      name: 'สินค้าทดสอบ',
      status: 'active',
      variants: [VARIANT],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = (created.body!.data as { id: string }).id;
    expect((await call('GET', '/products/test-product')).status).toBe(200);
    expect(
      (await call('DELETE', `/admin/products/${id}`, adminToken)).status,
    ).toBe(204);
  });

  it('admin products: แยกหน้าแอปพรีเมียม / wePAY และกรองตามสต๊อก', async () => {
    const category_id = ((await call('GET', '/categories')).body!.data as { id: string }[])[0]!.id;
    const make = async (slug: string, extra: Record<string, unknown>, variant: Record<string, unknown>) => {
      const res = await call('POST', '/admin/products', adminToken, {
        category_id, slug: `split-fixture-${slug}`, name: `Split ${slug}`, status: 'active', ...extra,
        variants: [{ ...VARIANT, ...variant }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return (res.body!.data as { id: string }).id;
    };
    await make('app', {}, {});
    const empty = await make('app-empty', {}, { delivery_mode: 'inventory' });
    await make('wepay', { kind: 'mobile' }, { delivery_mode: 'provider', provider_sku: 'wepay.mtopup.12CALL.50' });
    // เกมที่แอดมินส่งเอง ไม่ใช่ของ wePAY → อยู่แค่หน้ารวม
    await make('game-manual', { kind: 'game' }, {});

    type Row = { slug: string; in_stock: boolean; variants: { name: string; sale_price_satang: number; available: number | null }[] };
    const list = async (query: string) => {
      const res = await call('GET', `/admin/products?q=split-fixture&${query}`, adminToken);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body!.data as Row[];
    };
    const slugs = async (query: string) => (await list(query)).map((r) => r.slug.replace('split-fixture-', '')).sort();
    expect(await slugs('')).toEqual(['app', 'app-empty', 'game-manual', 'wepay']);
    expect(await slugs('group=app')).toEqual(['app', 'app-empty']);
    expect(await slugs('group=wepay')).toEqual(['wepay']);
    expect(await slugs('group=wepay&kind=game')).toEqual([]);
    expect(await slugs('group=app&stock=out')).toEqual(['app-empty']);
    expect(await slugs('group=app&stock=in')).toEqual(['app']);
    expect(await slugs(`group=app&category=${category_id}`)).toEqual(['app', 'app-empty']);
    expect((await list('group=app&stock=out'))[0]).toMatchObject({
      in_stock: false, variants: [{ sale_price_satang: 9900, available: 0 }],
    });

    // เก็บถาวรแล้วหายจากหน้าแยก เห็นเมื่อเลือกสถานะเอง
    expect((await call('DELETE', `/admin/products/${empty}`, adminToken)).status).toBe(204);
    expect(await slugs('group=app')).toEqual(['app']);
    expect(await slugs('group=app&status=archived')).toEqual(['app-empty']);
    await (await localDb()).query(`update public.products set status = 'archived' where slug like 'split-fixture-%'`);
  });

  it('จัดลำดับสินค้า: ในหมวดและสินค้าแนะนำแยกกัน มีผลกับหน้าร้าน', async () => {
    const cat = async (slug: string) =>
      ((await call('POST', '/admin/categories', adminToken, { name: slug, slug, parent_id: null })).body!.data as { id: string }).id;
    const category_id = await cat('order-fixture');
    const other = await cat('order-fixture-2');
    const make = async (slug: string, category = category_id) =>
      ((await call('POST', '/admin/products', adminToken, {
        category_id: category, slug: `order-${slug}`, name: `Order ${slug}`, status: 'active', is_featured: true, variants: [VARIANT],
      })).body!.data as { id: string }).id;
    const [a, b, c] = [await make('a'), await make('b'), await make('c')];
    const x = await make('x', other);
    // ยอดขาย c มากสุด → ยังไม่จัด = ตามยอดขาย
    await (await localDb()).query('update public.products set sold_count = 5 where id = $1', [c]);
    const shop = async (query: string) => {
      const res = await call('GET', `/products?${query}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (res.body!.data as { id: string }[]).map((p) => p.id);
    };
    const manual = 'category=order-fixture&sort=manual';
    expect((await shop(manual))[0]).toBe(c);
    const save = (ids: string[], category: string | null) =>
      call('POST', '/admin/products/reorder', adminToken, { ids, category_id: category });

    expect((await save([b, a, c], category_id)).status).toBe(200);
    expect(await shop(manual)).toEqual([b, a, c]);
    expect((await shop('category=order-fixture&sort=popular'))[0]).toBe(c);
    const listed = (await call('GET', `/admin/products/order?category=${category_id}`, adminToken)).body!.data as { id: string }[];
    expect(listed.map((p) => p.id)).toEqual([b, a, c]);

    // สินค้าแนะนำข้ามหมวดได้ และไม่กระทบลำดับในหมวด
    expect((await save([x, c, a, b], null)).status).toBe(200);
    const mine = new Set([a, b, c, x]);
    expect((await shop('featured=1&sort=manual&pageSize=60')).filter((id) => mine.has(id))).toEqual([x, c, a, b]);
    expect(await shop(manual)).toEqual([b, a, c]);
    // แบ่งหน้าแล้วต่อกันได้ครบ ไม่ซ้ำไม่ตกหล่น · ลำดับไม่หลุดไปในค่าตั้งสาธารณะ
    const all = await shop('featured=1&sort=manual&pageSize=60');
    const pages = [await shop('featured=1&sort=manual&pageSize=2&page=1'), await shop('featured=1&sort=manual&pageSize=2&page=2')];
    expect(pages.flat()).toEqual(all.slice(0, 4));
    expect((await (await localDb()).query("select is_public from public.store_settings where key = 'featured_order'")).rows)
      .toEqual([{ is_public: false }]);
    const adminOrder = (await call('GET', '/admin/products/order', adminToken)).body!.data as { id: string }[];
    expect(adminOrder.map((p) => p.id).filter((id) => mine.has(id))).toEqual([x, c, a, b]);

    // ปนสินค้านอกหมวด = ไม่บันทึกเลย · คนทั่วไปเรียกไม่ได้
    expect((await save([c, x], category_id)).body?.error?.code).toBe('product_mixed_groups');
    expect(await shop(manual)).toEqual([b, a, c]);
    expect((await call('POST', '/admin/products/reorder', undefined, { ids: [a], category_id })).status).toBe(401);

    // กลับไปเรียงตามยอดขาย: ล้างทีละกลุ่ม อีกกลุ่มต้องไม่หาย
    const reset = (body: unknown, token: string | undefined = adminToken) =>
      call('POST', '/admin/products/order/reset', token, body);
    const starred = async () => (await shop('featured=1&sort=manual&pageSize=60')).filter((id) => mine.has(id));
    expect((await call('POST', '/admin/products/order/reset', undefined, { category_id })).status).toBe(401);
    expect((await reset({})).status).toBeGreaterThanOrEqual(400);
    expect((await reset({ category_id })).status).toBe(200);
    expect((await shop(manual))[0]).toBe(c);
    expect(await starred()).toEqual([x, c, a, b]);
    expect((await save([b, a, c], category_id)).status).toBe(200);
    expect((await reset({ category_id: null })).status).toBe(200);
    expect((await starred())[0]).toBe(c);
    expect(await shop(manual)).toEqual([b, a, c]);
    await (await localDb()).query("update public.products set status = 'archived', is_featured = false where slug like 'order-_'");
  });

  it('ลบตัวเลือกสินค้า: ไม่เคยใช้ = ลบถาวร · มีประวัติ = ซ่อน กู้คืนได้', async () => {
    const database = await localDb();
    const category = (await call('POST', '/admin/categories', adminToken, { name: 'ลบตัวเลือก', slug: 'remove-fixture', parent_id: null }))
      .body!.data as { id: string };
    const product = (await call('POST', '/admin/products', adminToken, {
      category_id: category.id, slug: 'remove-fixture', name: 'Remove fixture', status: 'active',
      variants: ['keep', 'used', 'fresh'].map((code, sort) => ({ ...VARIANT, code, name: code, sort })),
    })).body!.data as { id: string };
    type V = { id: string; code: string; name: string; active: boolean; removed: boolean };
    const variants = async () =>
      ((await call('GET', `/admin/products/${product.id}`, adminToken)).body!.data as { variants: V[] }).variants;
    const [keep, used, fresh] = await variants();
    expect([keep!.name, used!.name, fresh!.name]).toEqual(['keep', 'used', 'fresh']);
    await database.query("insert into public.inventory (variant_id, secret_ciphertext) values ($1, 'x')", [used!.id]);
    const remove = (id: string, token: string | undefined = adminToken) => call('DELETE', `/admin/variants/${id}`, token);

    expect((await call('DELETE', `/admin/variants/${fresh!.id}`)).status).toBe(401);
    expect((await remove(fresh!.id)).body!.data).toEqual({ result: 'deleted' });
    expect((await remove(used!.id)).body!.data).toEqual({ result: 'hidden' });
    expect((await remove(used!.id)).body!.data).toEqual({ result: 'hidden' }); // กดซ้ำ ไม่เติมคำซ้ำ
    expect((await variants()).map((v) => [v.code, v.active, v.removed])).toEqual([
      ['keep', keep!.active, false],
      ['removed_used', false, true],
    ]);
    // ตัวที่ซ่อนไม่นับเป็นตัวที่เหลือ → ลบตัวสุดท้ายไม่ได้ · เปิดขายตรงๆ ไม่ได้ · ไม่ขึ้นในรายการ
    expect((await remove(keep!.id)).body?.error?.code).toBe('last_variant');
    expect((await call('PATCH', `/admin/variants/${used!.id}`, adminToken, { active: true })).status).toBe(404);
    const row = ((await call('GET', '/admin/products?q=Remove fixture', adminToken)).body!.data as { variants: V[] }[])[0]!;
    expect(row.variants.map((v) => v.name)).toEqual(['keep']);
    const packs = (await call('GET', '/admin/premium/variants', adminToken)).body!.data as { id: string }[];
    expect(packs.some((p) => p.id === used!.id)).toBe(false);

    // กู้คืนตอนที่มีตัวใหม่ใช้ code เดิมแล้ว → ได้ code ใหม่ กลับมาแบบปิดขาย
    await database.query(
      "insert into public.product_variants (product_id, code, name, sale_price_satang) values ($1, 'used', 'ใหม่', 100)", [product.id]);
    expect((await call('POST', `/admin/variants/${used!.id}/restore`, adminToken)).status).toBeLessThan(300);
    const back = (await variants()).find((v) => v.id === used!.id)!;
    expect(back).toMatchObject({ active: false, removed: false, code: expect.stringMatching(/^used_/) });
    expect((await call('PATCH', `/admin/variants/${used!.id}`, adminToken, { active: true })).status).toBe(200);

    // ตัวเลือกที่ผูกระบบอื่น (wePAY) → ให้ปิดขายแทน
    await database.query("update public.product_variants set delivery_mode = 'provider' where id = $1", [used!.id]);
    expect((await remove(used!.id)).body?.error?.code).toBe('variant_managed');
    await database.query("update public.products set status = 'archived' where id = $1", [product.id]);
  });

  it('ลงสต๊อกพร้อมหมายเหตุ: ขายเรียงฟอร์มและจอ · กฎในหมายเหตุถึงลูกค้าแทนกฎเดิม · ซ่อนตัวเลือกแล้วลูกค้าเก่ายังดูได้', async () => {
    const database = await localDb();
    const category = (await call('POST', '/admin/categories', adminToken, { name: 'หมายเหตุ', slug: 'note-fixture', parent_id: null }))
      .body!.data as { id: string };
    const rule = (await call('POST', '/admin/r/rule_sets', adminToken, { title: 'กฎเดิม', body: 'กฎของแพ็กเกจ', phase: 'both', active: true }))
      .body!.data as { id: string };
    const template = 'b8a44000-0000-4000-8000-000000000001'; // Netflix (อีเมล รหัสผ่าน จอ PIN หมดอายุ)
    const product = (await call('POST', '/admin/products', adminToken, {
      category_id: category.id, slug: 'note-fixture', name: 'Note fixture', status: 'active',
      variants: ['a', 'b'].map((code) => ({
        code, name: code, duration_days: 30, sale_price_satang: 1000, delivery_mode: 'inventory',
        form_template_id: template, rule_set_ids: [rule.id], expiry_mode: 'fixed',
      })),
    })).body!.data as { id: string };
    const { rows: [variant] } = await database.query<{ id: string }>(
      "select id from public.product_variants where product_id = $1 and code = 'a'", [product.id]);
    const form = (email: string, slots: number[], note?: string) => ({
      client_key: crypto.randomUUID(), slots, note,
      values: { account_email: email, password: 'pw', expires_at: '2030-01-31T23:59' },
    });
    const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const body = {
      variant_id: variant!.id,
      receipt: { client_key: crypto.randomUUID() },
      forms: [form('one@note.test', all, 'ห้ามใช้บนทีวี'), form('two@note.test', all)],
    };
    const saved = await call('POST', '/admin/premium/stock', adminToken, body);
    expect((saved.body!.data as { saved: unknown }).saved).toMatchObject({ sets_created: 2, units_created: 20, ready: 20 });
    const again = await call('POST', '/admin/premium/stock', adminToken, body);
    expect((again.body!.data as { saved: unknown }).saved).toMatchObject({ units_created: 0 });

    // แก้ข้อมูลชุดโดยไม่ส่งหมายเหตุ → หมายเหตุเดิมต้องอยู่
    const { rows: sets } = await database.query<{ id: string; form_no: number }>(
      'select id, form_no from public.stock_sets where variant_id = $1 order by created_at', [variant!.id]);
    expect(sets.map((s) => s.form_no)).toEqual([1, 2]);
    expect((await call('PUT', `/admin/premium/sets/${sets[0]!.id}`, adminToken, {
      values: { ...body.forms[0]!.values, password: 'pw-new' },
    })).body!.data).toMatchObject({ changed: 10 });

    const b = browser();
    const su = await b.auth.signUp({ email: 'note-buyer@test.local', password: 'premium-pass-123', options: { data: { username: 'note_buyer' } } });
    const token = su.data.session!.access_token;
    await database.query('update public.profiles set balance_satang = 100000 where id = $1', [su.data.user!.id]);
    const buy = async (quantity: number) => {
      const order = (await call('POST', '/premium/buy', token, {
        variant_id: variant!.id, quantity, inputs: {}, idempotency_key: crypto.randomUUID(),
      })).body!.data as { order_id: string };
      type Item = { rules: { body: string }[]; units: { slot: number; fields: { key: string; value: string }[] }[] };
      const get = async () =>
        ((await call('GET', `/premium/orders/${order.order_id}/delivery`, token)).body!.data as { items: Item[] }).items[0]!;
      return { get, item: await get() };
    };
    const value = (u: { fields: { key: string; value: string }[] }, key: string) => u.fields.find((f) => f.key === key)?.value;
    const first = await buy(1);
    expect(first.item.units.map((u) => [u.slot, value(u, 'account_email'), value(u, 'password'), value(u, 'usage_rule')]))
      .toEqual([[1, 'one@note.test', 'pw-new', 'ห้ามใช้บนทีวี']]);
    expect(first.item.rules).toEqual([]);
    expect((await buy(9)).item.units.map((u) => u.slot)).toEqual(all.slice(1));
    // ฟอร์ม 1 หมด → ต่อฟอร์ม 2 จอ 1 · ไม่มีหมายเหตุ = เห็นกฎของแพ็กเกจตามเดิม
    const second = await buy(1);
    expect(second.item.units.map((u) => [u.slot, value(u, 'account_email')])).toEqual([[1, 'two@note.test']]);
    expect(second.item.rules.map((r) => r.body)).toEqual(['กฎของแพ็กเกจ']);

    expect((await call('DELETE', `/admin/variants/${variant!.id}`, adminToken)).body!.data).toEqual({ result: 'hidden' });
    expect(value((await first.get()).units[0]!, 'password')).toBe('pw-new');
    await database.query("update public.products set status = 'archived' where id = $1", [product.id]);
  });

  it('ลงสต๊อกครั้งแรกโดยไม่ต้องเลือกแม่แบบก่อน: ของเดิมไม่หาย ยังขายได้ และไม่ถูกย้ายซ้ำ', async () => {
    const database = await localDb();
    const category = (await call('POST', '/admin/categories', adminToken, { name: 'ของเดิม', slug: 'old-stock', parent_id: null }))
      .body!.data as { id: string };
    const template = 'b8a44000-0000-4000-8000-000000000001';
    const product = (await call('POST', '/admin/products', adminToken, {
      category_id: category.id, slug: 'old-stock', name: 'Old stock', status: 'active',
      variants: [{ code: 'w', name: '7 วัน', duration_days: 7, sale_price_satang: 1000, delivery_mode: 'inventory' }],
    })).body!.data as { id: string };
    const { rows: [variant] } = await database.query<{ id: string }>(
      'select id from public.product_variants where product_id = $1', [product.id]);
    const id = variant!.id;
    const imported = await call('POST', '/admin/inventory', adminToken, {
      variant_id: id,
      rows: [{ secret: 'old1@shop.test / pw1', account_expires_at: '2030-01-31' }, { secret: 'old2@shop.test / pw2' }],
    });
    expect(imported.status).toBeLessThan(300);

    const body = (dry_run: boolean, slots: number[], form_template_id?: string) => ({
      variant_id: id, form_template_id, dry_run, receipt: { client_key: crypto.randomUUID() },
      forms: [{ client_key: crypto.randomUUID(), slots, values: { account_email: `new${slots[0]}@shop.test`, password: 'pw', expires_at: '2030-01-31T23:59' } }],
    });
    const state = async () => (await database.query<{ t: string | null; old: number; total: number }>(
      `select v.form_template_id as t, count(*) filter (where i.set_id is null)::int as old, count(*)::int as total
         from public.product_variants v join public.inventory i on i.variant_id = v.id where v.id = $1 group by 1`, [id])).rows[0];
    // ไม่บอกแบบฟอร์ม = ไม่รับ · ดูสรุปอย่างเดียว = ยังไม่เปลี่ยนอะไร
    expect((await call('POST', '/admin/premium/stock', adminToken, body(false, [1]))).body?.error?.code).toBe('no_template');
    expect((await call('POST', '/admin/premium/stock', adminToken, body(true, [1, 2], template))).body!.data)
      .toMatchObject({ summary: { units: 2, ready: 2 } });
    expect(await state()).toEqual({ t: null, old: 2, total: 2 });

    expect((await call('POST', '/admin/premium/stock', adminToken, body(false, [1, 2], template))).body!.data)
      .toMatchObject({ saved: { units_created: 2 } });
    expect(await state()).toEqual({ t: template, old: 0, total: 4 });
    await call('POST', '/admin/premium/stock', adminToken, body(false, [3], template));
    expect(await state()).toEqual({ t: template, old: 0, total: 5 });

    // ลูกค้าซื้อครบทุกชิ้นได้ ทั้งของเดิมและของใหม่ + วันหมดอายุเดิมยังอยู่
    const b = browser();
    const su = await b.auth.signUp({ email: 'old-buyer@test.local', password: 'premium-pass-123', options: { data: { username: 'old_buyer' } } });
    const token = su.data.session!.access_token;
    await database.query('update public.profiles set balance_satang = 100000 where id = $1', [su.data.user!.id]);
    const order = (await call('POST', '/premium/buy', token, { variant_id: id, quantity: 5, inputs: {}, idempotency_key: crypto.randomUUID() }))
      .body!.data as { order_id: string };
    const items = ((await call('GET', `/premium/orders/${order.order_id}/delivery`, token)).body!.data as {
      items: { units: { account_expires_at: string | null; fields: { key: string; value: string; secret: boolean }[] }[] }[];
    }).items;
    const old = items[0]!.units.flatMap((u) => u.fields.filter((f) => f.key === 'old_text').map((f) => ({ ...f, until: u.account_expires_at })));
    expect(items[0]!.units).toHaveLength(5);
    expect(old.map((f) => f.value).sort()).toEqual(['old1@shop.test / pw1', 'old2@shop.test / pw2']);
    expect(old.every((f) => f.secret)).toBe(true);
    expect(old.find((f) => f.value.startsWith('old1'))!.until).toMatch(/^2030-01-31/);
    expect(old.find((f) => f.value.startsWith('old2'))!.until).toBeNull();
    // ไม่ให้ยอดขายของเทสต์นี้ไปดันอันดับขายดีในเทสต์อื่น
    await database.query('update public.orders set is_test = true where id = $1', [order.order_id]);
    await database.query("update public.products set status = 'archived' where id = $1", [product.id]);
  });

  it('ตารางสต๊อกรายชิ้น: ลำดับตรงกับที่ขายจริง · ค้นหา · ดึงออกแล้วไม่ขายซ้ำ · ลบทั้งหมดไม่แตะของที่ขายแล้ว', async () => {
    const database = await localDb();
    const category = (await call('POST', '/admin/categories', adminToken, { name: 'ตารางสต๊อก', slug: 'items-fixture', parent_id: null }))
      .body!.data as { id: string };
    const product = (await call('POST', '/admin/products', adminToken, {
      category_id: category.id, slug: 'items-fixture', name: 'Items fixture', status: 'active',
      variants: [{
        code: 'a', name: 'จอหาร', duration_days: 30, sale_price_satang: 1000, delivery_mode: 'inventory',
        form_template_id: 'b8a44000-0000-4000-8000-000000000001', expiry_mode: 'fixed',
      }],
    })).body!.data as { id: string };
    const { rows: [variant] } = await database.query<{ id: string }>('select id from public.product_variants where product_id = $1', [product.id]);
    const id = variant!.id;
    const form = (email: string, slots: number[], expires = '2030-01-31T23:59') => ({
      client_key: crypto.randomUUID(), slots, values: { account_email: email, password: 'secret-pw', expires_at: expires },
    });
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 16);
    await call('POST', '/admin/premium/stock', adminToken, {
      variant_id: id, receipt: { client_key: crypto.randomUUID() },
      forms: [form('one@items.test', [3, 1, 2]), form('two@items.test', [1, 2]), form('soon@items.test', [1], soon)],
    });
    type Item = { id: string; ref: string; slot: number; status: string; text: string; too_soon: boolean };
    type List = { items: Item[]; counts: Record<string, number>; meta: { total: number; totalPages: number } };
    const list = async (query = '') =>
      (await call('GET', `/admin/premium/stock-items?variant=${id}${query}`, adminToken)).body!.data as List;
    const who = (i: Item) => `${/(\w+)@items/.exec(i.text)![1]}-${i.slot}`;

    const all = await list();
    expect(all.items.map(who)).toEqual(['one-1', 'one-2', 'one-3', 'two-1', 'two-2', 'soon-1']);
    expect(all.items.map((i) => i.too_soon)).toEqual([false, false, false, false, false, true]);
    expect(all.items[0]!.text).toContain('App: Items fixture · จอหาร');
    expect(all.items[0]!.text).toContain('secret-pw');
    expect((await list('&q=TWO@items')).items.map(who)).toEqual(['two-1', 'two-2']);
    expect((await list(`&q=${all.items[2]!.ref}`)).items.map(who)).toEqual(['one-3']);
    expect((await list('&sort=new')).items.map(who)).toEqual(['one-1', 'one-2', 'one-3', 'two-1', 'two-2', 'soon-1']);
    const paged = await list('&size=4&page=2');
    expect([paged.items.length, paged.meta]).toEqual([2, expect.objectContaining({ total: 6, totalPages: 2 })]);

    const b = browser();
    const su = await b.auth.signUp({ email: 'items-buyer@test.local', password: 'premium-pass-123', options: { data: { username: 'items_buyer' } } });
    const token = su.data.session!.access_token;
    await database.query('update public.profiles set balance_satang = 100000 where id = $1', [su.data.user!.id]);
    const buy = async () => {
      const order = (await call('POST', '/premium/buy', token, { variant_id: id, quantity: 1, inputs: {}, idempotency_key: crypto.randomUUID() }))
        .body!.data as { order_id: string };
      const { rows } = await database.query<{ id: string }>(
        'select i.id from public.inventory i join public.order_items o on o.id = i.delivered_order_item_id where o.order_id = $1', [order.order_id]);
      return rows[0]!.id;
    };
    // ซื้อได้ชิ้นแรกของตาราง → ดึงออก 3 ชิ้น → ซื้ออีกครั้งได้ชิ้นที่ 5
    expect(await buy()).toBe(all.items[0]!.id);
    for (const path of ['withdraw', 'clear'])
      expect((await call('POST', `/admin/premium/variants/${id}/${path}`, token, { count: 1 })).status).toBe(403);
    expect((await call('GET', `/admin/premium/stock-items?variant=${id}`, token)).status).toBe(403);
    const out = (await call('POST', `/admin/premium/variants/${id}/withdraw`, adminToken, { count: 3 })).body!.data as { items: { ref: string; text: string }[] };
    expect(out.items.map((i) => i.ref)).toEqual(all.items.slice(1, 4).map((i) => i.ref));
    expect(out.items[0]!.text).toContain('secret-pw');
    expect(await buy()).toBe(all.items[4]!.id);

    // ลบทั้งหมด: เหลือเฉพาะที่ขายแล้ว · ที่ลบ/ดึงออกยังดูย้อนหลังได้
    expect((await call('POST', `/admin/premium/variants/${id}/clear`, adminToken)).body!.data).toEqual({ removed: 1 });
    const left = await list();
    expect(left.items.map((i) => i.status)).toEqual(['delivered', 'delivered']);
    expect(left.counts).toEqual({ delivered: 2, void: 4 });
    expect((await list('&status=void')).items).toHaveLength(4);
    expect((await call('POST', `/admin/premium/variants/${id}/withdraw`, adminToken, { count: 1 })).status).toBe(422);

    // พักทั้งชุดแล้วกดเปิดขายรายจอ = ชุดกลับมาขายได้จริง
    await call('POST', '/admin/premium/stock', adminToken, {
      variant_id: id, receipt: { client_key: crypto.randomUUID() }, forms: [form('pause@items.test', [1, 2])],
    });
    const [first] = (await list()).items as (Item & { set_id: string })[];
    await call('POST', `/admin/premium/sets/${first!.set_id}/pause`, adminToken, { paused: true });
    expect((await list('&status=paused')).items).toHaveLength(2);
    await call('POST', '/admin/premium/units/bulk', adminToken, { ids: [first!.id], action: 'resume' });
    expect((await list()).counts).toMatchObject({ available: 1, paused: 1 });
    expect(await buy()).toBe(first!.id);
    // ย้อนวันออเดอร์ ไม่ให้เบียดอันดับขายดีของเทสต์อื่น
    await database.query("update public.orders set created_at = now() - interval '60 days', paid_at = now() - interval '60 days' where user_id = $1", [su.data.user!.id]);
    await database.query("update public.products set status = 'archived' where id = $1", [product.id]);
  });

  it('members: admin edits info and password, bans and unbans', async () => {
    const b = browser();
    const su = await b.auth.signUp({
      email: 'member@test.local',
      password: 'member-pass-1',
    });
    expect(su.error).toBeNull();
    const id = su.data.user!.id;

    const list = await call(
      'GET',
      '/admin/customers?q=member@test',
      adminToken,
    );
    const rows = list.body!.data as {
      id: string;
      email: string;
      balance_satang: number;
      total_spent_satang: number;
    }[];
    expect(rows.map((r) => r.id)).toContain(id);
    expect(rows[0]!.email).toBe('member@test.local');

    const edit = await call('PATCH', `/admin/customers/${id}`, adminToken, {
      display_name: 'สมาชิกใหม่',
      email: 'member2@test.local',
      phone: '0812345678',
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const pw = await call(
      'POST',
      `/admin/customers/${id}/password`,
      adminToken,
      { password: 'NewPass12345' },
    );
    expect(pw.status, JSON.stringify(pw.body)).toBe(200);
    expect(
      (
        await browser().auth.signInWithPassword({
          email: 'member2@test.local',
          password: 'member-pass-1',
        })
      ).error,
    ).not.toBeNull();
    const ok = await browser().auth.signInWithPassword({
      email: 'member2@test.local',
      password: 'NewPass12345',
    });
    expect(ok.error).toBeNull();
    const token = ok.data.session!.access_token;

    const ban = await call('POST', `/admin/customers/${id}/ban`, adminToken, {
      reason: 'ทดสอบระงับ',
    });
    expect(ban.status, JSON.stringify(ban.body)).toBe(200);
    expect((await call('GET', '/wallet', token)).status).toBe(401); // token ใช้ไม่ได้แล้ว
    expect(
      (
        await browser().auth.signInWithPassword({
          email: 'member2@test.local',
          password: 'NewPass12345',
        })
      ).error?.message,
    ).toMatch(/banned/i);
    const banned = await call(
      'GET',
      '/admin/customers?status=banned',
      adminToken,
    );
    expect((banned.body!.data as { id: string }[]).map((r) => r.id)).toContain(
      id,
    );

    expect(
      (await call('POST', `/admin/customers/${id}/unban`, adminToken)).status,
    ).toBe(200);
    expect(
      (
        await browser().auth.signInWithPassword({
          email: 'member2@test.local',
          password: 'NewPass12345',
        })
      ).error,
    ).toBeNull();
    // บัญชีแอดมินเองแก้จากหน้าสมาชิกไม่ได้
    const me = (await call('GET', '/me', adminToken)).body!.data as {
      userId: string;
    };
    expect(
      (
        await call('POST', `/admin/customers/${me.userId}/ban`, adminToken, {
          reason: 'ทดสอบ',
        })
      ).status,
    ).toBe(422);
  });

  it('keeps refresh sessions valid after 30 days of inactivity', async () => {
    const b = browser();
    const signed = await b.auth.signUp({
      email: 'long-session@test.local',
      password: 'long-session-pass-1',
    });
    expect(signed.error).toBeNull();

    const currentTime = Date.now();
    try {
      vi.setSystemTime(new Date(currentTime + 31 * 24 * 60 * 60 * 1000));
      const refreshed = await b.auth.refreshSession({
        refresh_token: signed.data.session!.refresh_token,
      });
      expect(refreshed.error).toBeNull();
      expect(refreshed.data.session).toBeTruthy();
    } finally {
      vi.setSystemTime(new Date(currentTime));
    }
  });

  it('profile v2: username once, self edits with history, password + email change, admin edits all', async () => {
    const b = browser();
    // สมัครพร้อมชื่อผู้ใช้ → trigger บันทึกให้ · ชื่อซ้ำ/คำสงวน → ปล่อยว่าง (สมัครไม่ล้ม)
    const a1 = await b.auth.signUp({
      email: 'pv-a@test.local',
      password: 'profile-pass-1',
      options: { data: { display_name: 'A', username: 'Nova_A' } },
    });
    expect(a1.error).toBeNull();
    const a2 = await browser().auth.signUp({
      email: 'pv-b@test.local',
      password: 'profile-pass-1',
      options: { data: { display_name: 'B', username: 'nova_a' } },
    });
    expect(a2.error).toBeNull();
    const avail = await call(
      'GET',
      '/users/username-available?username=NOVA_A',
    );
    expect(avail.body!.data).toMatchObject({ available: false });
    expect(
      (await call('GET', '/users/username-available?username=admin')).body!
        .data,
    ).toMatchObject({ available: false });
    expect(
      (await call('GET', '/users/username-available?username=fresh_name')).body!
        .data,
    ).toMatchObject({ available: true });

    const tokenOf = async (email: string, password: string) => {
      const s = await browser().auth.signInWithPassword({ email, password });
      expect(s.error).toBeNull();
      return s.data.session!.access_token;
    };
    const tokA = await tokenOf('pv-a@test.local', 'profile-pass-1');
    const tokB = await tokenOf('pv-b@test.local', 'profile-pass-1');
    const profA = (await call('GET', '/me/profile', tokA)).body!.data as {
      id: string;
      username: string | null;
      has_password: boolean;
    };
    expect(profA.username).toBe('nova_a');
    expect(profA.has_password).toBe(true);
    const profB = (await call('GET', '/me/profile', tokB)).body!.data as {
      id: string;
      username: string | null;
    };
    expect(profB.username).toBeNull();

    // ตั้งชื่อผู้ใช้ครั้งแรก: ซ้ำ = 409 · ถูก = 200 · ครั้งที่ 2 = 409 locked
    const dup = await call('POST', '/me/username', tokB, {
      username: 'NOVA_A',
    });
    expect(dup.status).toBe(409);
    expect(dup.body!.error!.code).toBe('username_taken');
    expect(
      (await call('POST', '/me/username', tokB, { username: 'root' })).status,
    ).toBe(400);
    expect(
      (await call('POST', '/me/username', tokB, { username: 'nova_b' })).status,
    ).toBe(200);
    const again = await call('POST', '/me/username', tokB, {
      username: 'nova_bb',
    });
    expect(again.body!.error!.code).toBe('username_locked');

    // แก้ข้อมูลเอง: username ส่งมาก็ไม่เปลี่ยน (ไม่อยู่ใน schema) + บันทึกประวัติเฉพาะช่องที่เปลี่ยน
    const edit = await call('PATCH', '/me/profile', tokB, {
      display_name: 'Bee',
      first_name: 'นภา',
      last_name: 'ใจดี',
      birth_date: '1998-04-02',
      gender: 'female',
      line_id: '@napa',
      facebook_url: 'https://facebook.com/napa',
      username: 'hacked_name',
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const after = (await call('GET', '/me/profile', tokB)).body!.data as Record<
      string,
      unknown
    >;
    expect(after).toMatchObject({
      username: 'nova_b',
      first_name: 'นภา',
      birth_date: '1998-04-02',
      line_id: '@napa',
    });
    expect(
      (
        await call('PATCH', '/me/profile', tokB, {
          facebook_url: 'https://evil.example/x',
        })
      ).status,
    ).toBe(400);
    expect(
      (await call('PATCH', '/me/profile', tokB, { birth_date: '2999-01-01' }))
        .status,
    ).toBe(400);
    // รูปของคนอื่นใช้ไม่ได้
    expect(
      (
        await call('PATCH', '/me/profile', tokB, {
          avatar_path: `${profA.id}/00000000-0000-4000-8000-000000000000.webp`,
        })
      ).status,
    ).toBe(403);
    const up = await call('POST', '/me/avatar/upload', tokB, {
      content_type: 'image/webp',
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect((up.body!.data as { path: string }).path).toMatch(
      new RegExp(`^${profB.id}/`),
    );

    const hist = (await call('GET', '/me/profile/history', tokB)).body!
      .data as { field: string; source: string; new_value: string | null }[];
    const fields = hist.map((h) => h.field);
    expect(fields).toEqual(
      expect.arrayContaining([
        'username',
        'first_name',
        'birth_date',
        'gender',
      ]),
    );
    expect(hist.map((h) => h.new_value)).not.toContain('hacked_name');
    expect(hist.every((h) => h.source === 'self')).toBe(true);
    // คนอื่นเห็นแค่ประวัติของตัวเอง
    const histA = (await call('GET', '/me/profile/history', tokA)).body!
      .data as unknown[];
    expect(histA).toHaveLength(0);
    // ลูกค้าเรียก endpoint แอดมินไม่ได้
    expect(
      (await call('GET', `/admin/customers/${profB.id}/history`, tokA)).status,
    ).toBe(403);

    // เปลี่ยนรหัสผ่านเอง: รหัสเดิมผิด = 401 · ถูก = ใช้รหัสใหม่ได้ + ประวัติไม่มีค่ารหัส
    const wrong = await call('POST', '/me/password', tokB, {
      current_password: 'nope-nope-1',
      new_password: 'BrandNew12345',
    });
    expect(wrong.status).toBe(401);
    const changed = await call('POST', '/me/password', tokB, {
      current_password: 'profile-pass-1',
      new_password: 'BrandNew12345',
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const tokB2 = await tokenOf('pv-b@test.local', 'BrandNew12345');
    // หลังตรวจรหัสเดิม client กลางยังเป็น service role (อ่านทุกบัญชีได้)
    expect(
      (await call('GET', `/admin/customers/${profA.id}`, adminToken)).status,
    ).toBe(200);

    // เปลี่ยนอีเมล (โหมดพัฒนาเปลี่ยนทันที) → trigger sync เข้า profiles + บันทึกประวัติ
    const local = browser();
    await local.auth.setSession({ access_token: tokB2, refresh_token: 'x' });
    const upd = await local.auth.updateUser({ email: 'pv-b2@test.local' });
    expect(upd.error).toBeNull();
    const prof2 = (await call('GET', '/me/profile', tokB2)).body!.data as {
      email: string;
    };
    expect(prof2.email).toBe('pv-b2@test.local');

    // แอดมินแก้ได้ทุกช่อง รวมชื่อผู้ใช้ (ซ้ำ = 409) และเห็นประวัติพร้อมชื่อคนแก้
    expect(
      (
        await call('PATCH', `/admin/customers/${profB.id}`, adminToken, {
          username: 'nova_a',
        })
      ).status,
    ).toBe(409);
    const adm = await call(
      'PATCH',
      `/admin/customers/${profB.id}`,
      adminToken,
      {
        username: 'nova_bee',
        last_name: 'มีสุข',
        email: 'pv-b3@test.local',
      },
    );
    expect(adm.status, JSON.stringify(adm.body)).toBe(200);
    expect(adm.body!.data).toMatchObject({
      username: 'nova_bee',
      email: 'pv-b3@test.local',
    });
    const ah = (
      await call('GET', `/admin/customers/${profB.id}/history`, adminToken)
    ).body!.data as {
      field: string;
      source: string;
      old_value: string | null;
      new_value: string | null;
      actor: { display_name: string } | null;
    }[];
    const byAdmin = ah.filter((h) => h.source === 'admin');
    expect(byAdmin.map((h) => h.field).sort()).toEqual([
      'email',
      'last_name',
      'username',
    ]);
    expect(byAdmin[0]!.actor?.display_name).toBe('Admin');
    // trigger อีเมลไม่บันทึกซ้ำตอนแอดมินเปลี่ยน
    expect(ah.filter((h) => h.field === 'email')).toHaveLength(2);
    const pwRow = ah.find((h) => h.field === 'password');
    expect(pwRow?.old_value).toBeNull();
    expect(pwRow?.new_value).toBe('เปลี่ยนแล้ว');
    await tokenOf('pv-b3@test.local', 'BrandNew12345');
    // แท็บประวัติสั่งซื้อ: กรองตามประเภทได้ (ยังไม่มีออเดอร์ = ว่าง)
    const kindList = await call('GET', '/orders?kind=game', tokB2);
    expect(kindList.status, JSON.stringify(kindList.body)).toBe(200);
    expect(kindList.body!.data).toEqual([]);
  });

  it('without Redis: username login is limited by the database counter instead of failing closed', async () => {
    const b = browser();
    const su = await b.auth.signUp({
      email: 'rl-user@test.local',
      password: 'limit-pass-1',
      options: { data: { display_name: 'RL', username: 'ratelimit_me' } },
    });
    expect(su.error).toBeNull();
    // ไม่มี Redis (REDIS_URL ว่าง) → ใช้ตัวนับในฐานข้อมูล rate_limit_hit (เดิม production ตอบ 429 ทุกครั้ง)
    const ok = await call('POST', '/auth/login-username', undefined, {
      username: 'ratelimit_me',
      password: 'limit-pass-1',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++)
      statuses.push(
        (
          await call('POST', '/auth/login', undefined, {
            // ผิดด้วยชื่อผู้ใช้ 3 ครั้ง + อีเมล 2 ครั้ง → นับรวมที่บัญชีเดียวกัน (users/login-guard.ts)
            identifier: i < 3 ? 'ratelimit_me' : 'RL-User@test.local',
            password: 'wrong-pass-1',
          })
        ).status,
      );
    // นับเฉพาะครั้งที่ผิด: ล็อกอินสำเร็จครั้งแรกไม่นับ · ผิด 5 ครั้งยังตอบ 401 ตามปกติ
    expect(statuses).toEqual([401, 401, 401, 401, 401]);
    // ครั้งที่ 6 โดนล็อก 15 นาที → 429 แม้รหัสถูก
    const locked = await call('POST', '/auth/login', undefined, {
      identifier: 'ratelimit_me',
      password: 'limit-pass-1',
    });
    expect(locked.status).toBe(429);
  });

  it('signup, resend and password reset emails come from the API (no Supabase mailer limit)', async () => {
    const res = await call('POST', '/auth/signup', undefined, {
      email: 'Own-Mail@test.local',
      password: 'OwnMail123',
      username: 'own_mailer',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const link = (res.body!.data as { status: string; dev_link?: string })
      .dev_link!;
    expect(link).toMatch(/\/auth\/confirm\?token_hash=.+&type=signup&next=%2Faccount$/);

    // หน้าเว็บ /auth/confirm เรียก verifyOtp(token_hash) → ได้ session · ลิงก์ใช้ได้ครั้งเดียว
    const tokenHash = new URL(link).searchParams.get('token_hash')!;
    const v = await browser().auth.verifyOtp({ token_hash: tokenHash, type: 'signup' });
    expect(v.error).toBeNull();
    const me = (await call('GET', '/me/profile', v.data.session!.access_token))
      .body!.data as { username: string; email: string };
    expect(me).toMatchObject({ username: 'own_mailer', email: 'own-mail@test.local' });
    const reuse = await browser().auth.verifyOtp({ token_hash: tokenHash, type: 'signup' });
    expect(reuse.error).not.toBeNull();

    // ชื่อผู้ใช้ซ้ำ = 409 · อีเมลซ้ำ = ตอบเหมือนสำเร็จ (ส่งอีเมลแจ้งเจ้าของแทน ไม่บอกว่ามีบัญชี)
    const dupName = await call('POST', '/auth/signup', undefined, {
      email: 'other-mail@test.local',
      password: 'OwnMail123',
      username: 'own_mailer',
    });
    expect(dupName.status).toBe(409);
    const dupEmail = await call('POST', '/auth/signup', undefined, {
      email: 'own-mail@test.local',
      password: 'OwnMail123',
      username: 'own_mailer2',
    });
    expect(dupEmail.status).toBe(200);
    expect(
      (dupEmail.body!.data as { dev_link?: string }).dev_link,
    ).toMatch(/\/login$/);

    // ลืมรหัสผ่าน: ลิงก์ recovery → /reset-password · อีเมลที่ไม่มีบัญชีตอบเหมือนกันแต่ไม่มีลิงก์
    const reset = await call('POST', '/auth/password-reset', undefined, {
      email: 'own-mail@test.local',
    });
    const resetLink = (reset.body!.data as { dev_link?: string }).dev_link!;
    expect(resetLink).toMatch(/type=recovery&next=%2Freset-password$/);
    const rv = await browser().auth.verifyOtp({
      token_hash: new URL(resetLink).searchParams.get('token_hash')!,
      type: 'recovery',
    });
    expect(rv.error).toBeNull();
    const ghost = await call('POST', '/auth/password-reset', undefined, {
      email: 'nobody-here@test.local',
    });
    expect(ghost.status).toBe(200);
    expect(ghost.body!.data).toEqual({ status: 'email_sent' });

    // ส่งเกิน 3 ครั้ง/10 นาที ต่ออีเมลเดียว = 429 (กันยิงอีเมลใส่คนอื่น) — อีเมลอื่นยังส่งได้
    const resend = () =>
      call('POST', '/auth/resend', undefined, { email: 'own-mail@test.local' });
    expect((await resend()).status).toBe(429);
    expect(
      (
        await call('POST', '/auth/resend', undefined, {
          email: 'someone-else@test.local',
        })
      ).status,
    ).toBe(200);
  });

  it('member deletes own account: personal data cleared, login blocked, email reusable', async () => {
    const b = browser();
    const su = await b.auth.signUp({
      email: 'del-me@test.local',
      password: 'delete-pass-1',
      options: { data: { display_name: 'Del', username: 'delete_me' } },
    });
    expect(su.error).toBeNull();
    const tok = (
      await browser().auth.signInWithPassword({
        email: 'del-me@test.local',
        password: 'delete-pass-1',
      })
    ).data.session!.access_token;
    const me = (await call('GET', '/me/profile', tok)).body!.data as {
      id: string;
    };
    await call('PATCH', '/me/profile', tok, {
      phone: '0812345678',
      first_name: 'ลบ',
    });

    // คำยืนยันผิด = 400 · รหัสผ่านผิด = 401
    expect(
      (await call('POST', '/me/delete', tok, { confirm: 'ok', password: 'delete-pass-1' }))
        .status,
    ).toBe(400);
    expect(
      (await call('POST', '/me/delete', tok, { confirm: 'ลบบัญชี', password: 'nope-1234' }))
        .status,
    ).toBe(401);

    // มีเงินในกระเป๋า = ห้ามลบ
    const setBal = (body: Record<string, unknown>) =>
      call('POST', `/admin/customers/${me.id}/balance`, adminToken, body);
    expect(
      (await setBal({ set_satang: 2000, expected_satang: 0, credit: true }))
        .status,
    ).toBe(200);
    const blocked = await call('POST', '/me/delete', tok, {
      confirm: 'ลบบัญชี',
      password: 'delete-pass-1',
    });
    expect(blocked.status).toBe(422);
    expect(blocked.body!.error!.code).toBe('balance_remaining');
    await setBal({ set_satang: 0, expected_satang: 2000 });

    const done = await call('POST', '/me/delete', tok, {
      confirm: 'ลบบัญชี',
      password: 'delete-pass-1',
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);

    // แอดมินเห็นเป็นบัญชีที่ลบแล้ว ข้อมูลส่วนตัวหายหมด
    const row = (await call('GET', `/admin/customers/${me.id}`, adminToken))
      .body!.data as Record<string, unknown>;
    const p = (row.profile ?? row) as Record<string, unknown>;
    expect(p).toMatchObject({
      username: null,
      phone: null,
      first_name: null,
      display_name: 'บัญชีที่ลบแล้ว',
    });
    expect(String(p.email)).toMatch(/@deleted\.invalid$/);
    expect(p.banned_at).toBeTruthy();

    // เข้าสู่ระบบด้วยอีเมลเดิมไม่ได้ และสมัครใหม่ด้วยอีเมลเดิมได้
    const again = await browser().auth.signInWithPassword({
      email: 'del-me@test.local',
      password: 'delete-pass-1',
    });
    expect(again.error).not.toBeNull();
    const fresh = await browser().auth.signUp({
      email: 'del-me@test.local',
      password: 'delete-pass-2',
    });
    expect(fresh.error).toBeNull();
    // ชื่อผู้ใช้เดิมว่างให้คนอื่นใช้ได้
    expect(
      (await call('GET', '/users/username-available?username=delete_me')).body!
        .data,
    ).toMatchObject({ available: true });
  });

  it('members list: role + delete from admin, permission rules, topup summary', async () => {
    const db = await localDb();
    const join = async (email: string) => {
      const r = await browser().auth.signUp({ email, password: 'manage-pass-1' });
      expect(r.error).toBeNull();
      return { id: r.data.user!.id, token: r.data.session!.access_token };
    };
    const m = await join('manage-me@test.local');
    const boss = await join('manage-boss@test.local');
    const path = `/admin/customers/${m.id}`;
    const setRole = (id: string, role: string, token = adminToken) =>
      call('PUT', `/admin/customers/${id}/role`, token, { role });
    const row = async (q = 'manage-me@') =>
      (
        (await call('GET', `/admin/customers?q=${q}`, adminToken)).body!.data as {
          id: string;
          roles: string[];
        }[]
      ).find((r) => r.id === m.id);

    expect((await row())!.roles).toEqual(['customer']);
    // ลูกค้าทั่วไปเรียกไม่ได้
    expect((await setRole(m.id, 'admin', m.token)).status).toBe(403);
    expect((await call('DELETE', path, m.token)).status).toBe(403);
    expect((await call('GET', `${path}/topups`, m.token)).status).toBe(403);

    // ตำแหน่งมีทีละอย่าง: ตัวแทน → เลขา → ลูกค้า
    expect((await setRole(m.id, 'super_admin')).status).toBe(400);
    expect((await setRole(m.id, 'reseller')).status).toBe(200);
    expect((await row())!.roles.sort()).toEqual(['customer', 'reseller']);
    expect((await setRole(m.id, 'secretary')).status).toBe(200);
    expect((await row())!.roles.sort()).toEqual(['customer', 'secretary']);

    // แอดมินธรรมดา: ตั้งตัวแทนได้ แต่ตั้งแอดมิน/แตะบัญชีผู้ดูแลไม่ได้
    expect((await setRole(boss.id, 'admin')).status).toBe(200);
    expect((await setRole(m.id, 'customer', boss.token)).status).toBe(403);
    expect((await call('DELETE', path, adminToken)).body!.error!.code).toBe('staff_account');
    expect((await setRole(m.id, 'customer')).status).toBe(200);
    expect((await setRole(m.id, 'admin', boss.token)).status).toBe(403);
    expect((await setRole(m.id, 'reseller', boss.token)).status).toBe(200);
    // ตัวเองเปลี่ยนตำแหน่ง/ลบตัวเองไม่ได้
    expect((await setRole(boss.id, 'customer', boss.token)).status).toBe(422);
    expect((await call('DELETE', `/admin/customers/${boss.id}`, boss.token)).status).toBe(422);

    // ปรับยอดตัวเอง: แอดมินธรรมดาไม่ได้ · เจ้าของร้านได้ และปรับให้แอดมินได้ด้วย
    const setBalance = (id: string, set: number, expected: number, token = adminToken) =>
      call('POST', `/admin/customers/${id}/balance`, token, { set_satang: set, expected_satang: expected });
    expect((await setBalance(boss.id, 9900, 0, boss.token)).body!.error!.code).toBe('self_balance');
    expect((await setBalance(boss.id, 9900, 0)).status).toBe(200);
    // ประวัติเงินบอกว่าใครปรับ · manual=1 = เฉพาะที่ทีมงานปรับเอง · ลูกค้าไม่เห็นชื่อทีมงาน
    await db.query("update public.wallet_transactions set created_at = created_at - interval '1 minute' where user_id = $1", [boss.id]);
    expect((await setBalance(boss.id, 9000, 9900)).status).toBe(200);
    await db.query(
      "insert into public.wallet_transactions (user_id, delta_satang, balance_after, reason, ref_id) values ($1, -100, 8900, 'purchase', gen_random_uuid()), ($1, 100, 9000, 'refund', gen_random_uuid())",
      [boss.id],
    );
    type Entry = { delta_satang: number; actor: { display_name: string; customer_code: string } | null };
    const wallet = async (query = '') =>
      (await call('GET', `/admin/customers/${boss.id}/wallet${query}`, adminToken)).body!.data as Entry[];
    expect(await wallet()).toHaveLength(4);
    const manual = await wallet('?manual=1');
    expect(manual.map((t) => t.delta_satang)).toEqual([-900, 9900]);
    expect(manual.every((t) => t.actor?.display_name === 'Admin' && /^VZX-/.test(t.actor.customer_code))).toBe(true);
    expect(JSON.stringify((await call('GET', '/wallet', boss.token)).body)).not.toContain('actor');
    const owner = (
      await db.query<{ id: string; balance: number }>(
        "select id, balance_satang::int as balance from public.profiles where email = 'admin@test.local'",
      )
    ).rows[0]!;
    expect((await setBalance(owner.id, owner.balance + 100, owner.balance)).status).toBe(200);
    expect((await setBalance(owner.id, owner.balance, owner.balance + 100)).status).toBe(200);

    // ยอดเติมเงินรวมนับเฉพาะรายการเติมเงิน ไม่นับยอดที่แอดมินปรับ
    await db.query(
      "insert into public.wallet_transactions (user_id, delta_satang, balance_after, reason) values ($1, 33000, 33000, 'topup'), ($1, 2300, 35300, 'topup'), ($1, 900, 36200, 'adjust')",
      [m.id],
    );
    const top = (await call('GET', `${path}/topups`, adminToken)).body!.data as {
      total_satang: number;
      recent: { delta_satang: number; method: string | null }[];
    };
    expect(top.total_satang).toBe(35300);
    expect(top.recent).toHaveLength(2);
    expect(top.recent.every((r) => r.method === null)).toBe(true); // ไม่มีรายการต้นทาง = ไม่ทราบช่องทาง

    // บอกช่องทางของแต่ละยอด: สแกนจ่าย · ทรูมันนี่ · แนบสลิป · ซองทรูมันนี่
    const sources = (
      await db.query<{ id: string; delta: number }>(
        `with g as (insert into public.wallet_gateway_topups (user_id, amount_satang, method, status)
             values ($1, 2100, 'promptpay', 'approved'), ($1, 2200, 'truemoney', 'approved') returning id, amount_satang),
           t as (insert into public.wallet_topups (user_id, amount_satang, status, storage_path, gift_hash)
             values ($1, 2300, 'approved', 'member-topup/slip.jpg', null), ($1, 2400, 'approved', null, 'member-topup-gift') returning id, amount_satang)
         select id, amount_satang::int as delta from g union all select id, amount_satang::int from t`,
        [m.id],
      )
    ).rows;
    for (const s of sources)
      await db.query(
        "insert into public.wallet_transactions (user_id, delta_satang, balance_after, reason, ref_id, created_at) values ($1, $2, $2, 'topup', $3, now() + interval '1 minute')",
        [m.id, s.delta, s.id],
      );
    const named = (await call('GET', `${path}/topups`, adminToken)).body!.data as typeof top;
    expect(
      Object.fromEntries(named.recent.filter((r) => r.method).map((r) => [r.delta_satang, r.method])),
    ).toEqual({ 2100: 'promptpay', 2200: 'truemoney', 2300: 'bank', 2400: 'gift' });

    // มีเงินเหลือ = ลบไม่ได้ · ปรับเป็น 0 แล้วลบได้ และหายจากรายชื่อ
    const balance = (set: number, expected: number) =>
      call('POST', `${path}/balance`, adminToken, { set_satang: set, expected_satang: expected });
    expect((await balance(5000, 0)).status).toBe(200);
    expect((await call('DELETE', path, adminToken)).body!.error!.code).toBe('balance_remaining');
    expect((await balance(0, 5000)).status).toBe(200);
    expect((await call('DELETE', path, adminToken)).status).toBeLessThan(300);
    expect(await row()).toBeUndefined();
    expect(await row('บัญชีที่ลบแล้ว')).toBeUndefined();
    expect((await call('GET', path, adminToken)).status).toBe(200); // ประวัติยังเปิดดูได้
    expect((await call('DELETE', path, adminToken)).body!.error!.code).toBe('account_deleted');
    expect((await setRole(m.id, 'reseller')).body!.error!.code).toBe('account_deleted');
    expect(
      (await browser().auth.signInWithPassword({ email: 'manage-me@test.local', password: 'manage-pass-1' })).error,
    ).not.toBeNull();
  });

  it('username rules v2 + suggestions + login with username + set balance', async () => {
    // กติกาใหม่: ขึ้นต้นตัวอักษร · ห้าม _ หัว/ท้าย/ติดกัน · ห้ามคำต้องห้ามปนในชื่อ
    for (const bad of [
      '_abc',
      'abc_',
      'a__bc',
      '1abc',
      'my_admin',
      'varinz_shop',
    ]) {
      const r = await call('GET', `/users/username-available?username=${bad}`);
      expect(r.body!.data, bad).toMatchObject({ available: false });
    }
    const su = await browser().auth.signUp({
      email: 'un-login@test.local',
      password: 'login-pass-1',
      options: { data: { display_name: 'U', username: 'mint_u' } },
    });
    expect(su.error).toBeNull();
    // ชื่อต้องห้ามตอนสมัคร → trigger ปล่อยว่าง (สมัครไม่ล้ม)
    const su2 = await browser().auth.signUp({
      email: 'un-bad@test.local',
      password: 'login-pass-1',
      options: { data: { display_name: 'X', username: 'shop_admin' } },
    });
    expect(su2.error).toBeNull();
    const badTok = (
      await browser().auth.signInWithPassword({
        email: 'un-bad@test.local',
        password: 'login-pass-1',
      })
    ).data.session!.access_token;
    expect((await call('GET', '/me/profile', badTok)).body!.data).toMatchObject(
      {
        username: null,
      },
    );

    // ชื่อซ้ำ → เสนอ 3 ชื่อที่ว่างจริงและผ่านกติกา
    const taken = (
      await call('GET', '/users/username-available?username=mint_u')
    ).body!.data as { available: boolean; suggestions: string[] };
    expect(taken.available).toBe(false);
    expect(taken.suggestions).toHaveLength(3);
    for (const name of taken.suggestions)
      expect(
        (await call('GET', `/users/username-available?username=${name}`)).body!
          .data,
        name,
      ).toMatchObject({ available: true });

    // เข้าสู่ระบบด้วยชื่อผู้ใช้ (ตัวพิมพ์ใหญ่ได้) → ได้ session ของบัญชีนั้น
    const ok = await call('POST', '/auth/login-username', undefined, {
      username: 'MINT_U',
      password: 'login-pass-1',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const login = ok.body!.data as {
      access_token: string;
      refresh_token: string;
      email?: string;
    };
    expect(login.refresh_token).toBeTruthy();
    expect(login.email).toBeUndefined(); // ไม่ส่งอีเมลกลับ
    expect(
      (await call('GET', '/me/profile', login.access_token)).body!.data,
    ).toMatchObject({
      username: 'mint_u',
    });
    // รหัสผิด / ไม่มีชื่อนี้ → 401 ข้อความเดียวกัน (ไม่บอกว่ามีชื่อไหม)
    const wrong = await call('POST', '/auth/login-username', undefined, {
      username: 'mint_u',
      password: 'wrong-pass-1',
    });
    const ghost = await call('POST', '/auth/login-username', undefined, {
      username: 'ghost_user',
      password: 'wrong-pass-1',
    });
    expect(wrong.status).toBe(401);
    expect(ghost.status).toBe(401);
    expect(wrong.body!.error!.message).toBe(ghost.body!.error!.message);

    // ตั้งยอดเงินใหม่ (หลังบ้าน): เพิ่ม → หัก → ยอดเปลี่ยนระหว่างแก้ = 409 → เท่าเดิม = 422 → ติดลบ = 400
    const uid = (await call('GET', '/me/profile', login.access_token)).body!
      .data as {
      id: string;
    };
    const setBal = (body: Record<string, unknown>) =>
      call('POST', `/admin/customers/${uid.id}/balance`, adminToken, body);
    const up = await setBal({
      set_satang: 15000,
      expected_satang: 0,
      credit: true,
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body!.data).toMatchObject({ balance_satang: 15000 });
    const down = await setBal({ set_satang: 5000, expected_satang: 15000 });
    expect(down.body!.data).toMatchObject({ balance_satang: 5000 });
    const stale = await setBal({ set_satang: 9000, expected_satang: 15000 });
    expect(stale.status).toBe(409);
    expect(stale.body!.error!.code).toBe('balance_changed');
    expect(
      (await setBal({ set_satang: 5000, expected_satang: 5000 })).status,
    ).toBe(422);
    expect(
      (await setBal({ set_satang: -1, expected_satang: 5000 })).status,
    ).toBe(400);
    // คืนเครดิตตอนลดยอด → ไม่ได้
    expect(
      (await setBal({ set_satang: 1000, expected_satang: 5000, credit: true }))
        .status,
    ).toBe(422);
    const ledger = (
      await call('GET', `/admin/customers/${uid.id}/wallet`, adminToken)
    ).body!.data as {
      reason: string;
      delta_satang: number;
      balance_after: number;
    }[];
    expect(
      ledger
        .sort((a, b) => a.reason.localeCompare(b.reason))
        .map((t) => [t.reason, t.delta_satang, t.balance_after]),
    ).toEqual([
      ['adjust', -10000, 5000],
      ['refund', 15000, 15000],
    ]);
  });

  it('wallet: top up with a slip → admin approves → pay an order from the balance', async () => {
    const b = browser();
    const su = await b.auth.signUp({
      email: 'wallet@test.local',
      password: 'wallet-pass-1',
    });
    const token = su.data.session!.access_token;
    const id = su.data.user!.id;

    const requestUpload = () =>
      call('POST', '/wallet/topups/upload', token, { content_type: 'image/png' });
    vi.setSystemTime(new Date());
    const [up, secondUpload] = await Promise.all([
      requestUpload(),
      requestUpload(),
    ]).finally(() => vi.useRealTimers());
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const { path, token: uploadToken } = up.body!.data as {
      path: string;
      token: string;
    };
    const png = new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9])], {
      type: 'image/png',
    });
    expect(
      (
        await b.storage
          .from('payment-slips')
          .uploadToSignedUrl(path, uploadToken, png, {
            contentType: 'image/png',
          })
      ).error,
    ).toBeNull();
    const topup = await call('POST', '/wallet/topups', token, {
      amount_satang: 50000,
      storage_path: path,
    });
    expect(topup.status, JSON.stringify(topup.body)).toBe(201);

    const queue = await call('GET', '/admin/wallet/topups', adminToken);
    const items = queue.body!.data as { id: string; user: { email: string } }[];
    const mine = items.find((t) => t.user.email === 'wallet@test.local')!;
    expect(mine).toBeTruthy();
    expect(
      (
        await call('POST', '/admin/wallet/topups/review', adminToken, {
          topup_id: mine.id,
          decision: 'approve',
          trans_ref: 'WALLET-FIXTURE-500',
          receiver_account: FIXTURE_BANK,
          verified_amount_satang: 50000,
          transferred_at: new Date().toISOString(),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call('POST', '/admin/wallet/topups/review', adminToken, {
          topup_id: mine.id,
          decision: 'approve',
        })
      ).status,
    ).toBe(409);

    expect(secondUpload.status, JSON.stringify(secondUpload.body)).toBe(201);
    const second = secondUpload.body!.data as { path: string; token: string };
    expect(second.path).not.toBe(path);
    expect(
      (
        await b.storage.from('payment-slips').uploadToSignedUrl(
          second.path,
          second.token,
          new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 10])], {
            type: 'image/png',
          }),
          { contentType: 'image/png' },
        )
      ).error,
    ).toBeNull();
    const duplicate = await call('POST', '/wallet/topups', token, {
      amount_satang: 50000,
      storage_path: second.path,
    });
    expect(duplicate.status).toBe(201);
    const duplicateId = (duplicate.body!.data as { id: string }).id;
    expect(
      (
        await call('POST', '/admin/wallet/topups/review', adminToken, {
          topup_id: duplicateId,
          decision: 'approve',
          trans_ref: 'wallet-fixture-500',
          receiver_account: FIXTURE_BANK,
          verified_amount_satang: 50000,
          transferred_at: new Date().toISOString(),
        })
      ).status,
    ).toBe(409);

    // admin adjust
    const adj = await call(
      'POST',
      `/admin/customers/${id}/balance`,
      adminToken,
      { delta_satang: -10000, note: 'ทดสอบหัก' },
    );
    expect(adj.status, JSON.stringify(adj.body)).toBe(200);
    expect((adj.body!.data as { balance_satang: number }).balance_satang).toBe(
      40000,
    );
    // คืนเครดิต ไม่ใส่หมายเหตุก็ได้ → บันทึกเป็น reason refund · คืนเครดิตยอดติดลบไม่ได้
    const credit = await call(
      'POST',
      `/admin/customers/${id}/balance`,
      adminToken,
      { delta_satang: 5000, kind: 'refund' },
    );
    expect(credit.status, JSON.stringify(credit.body)).toBe(200);
    expect(
      (credit.body!.data as { balance_satang: number }).balance_satang,
    ).toBe(45000);
    const badCredit = await call(
      'POST',
      `/admin/customers/${id}/balance`,
      adminToken,
      { delta_satang: -5000, kind: 'refund' },
    );
    expect(badCredit.status).toBe(400); // ข้อมูลไม่ผ่านการตรวจ (zod) → 400
    const noNote = await call(
      'POST',
      `/admin/customers/${id}/balance`,
      adminToken,
      { delta_satang: -5000, note: '' },
    );
    expect(noNote.status, JSON.stringify(noNote.body)).toBe(200);
    const ledger = await call(
      'GET',
      `/admin/customers/${id}/wallet`,
      adminToken,
    );
    expect(ledger.status).toBe(200);
    const rows = ledger.body!.data as {
      reason: string;
      note: string | null;
    }[];
    expect(rows.slice(0, 2).map((r) => [r.reason, r.note])).toEqual([
      ['adjust', null],
      ['refund', null],
    ]);

    // buy with wallet
    const detail = await call('GET', '/products/test-wallet-product');
    expect(detail.status).toBe(404);
    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
    }[];
    const created = await call('POST', '/admin/products', adminToken, {
      category_id: cats[0]!.id,
      slug: 'test-wallet-product',
      name: 'สินค้าทดสอบกระเป๋า',
      status: 'active',
      variants: [{ ...VARIANT, code: 'w1', sale_price_satang: 30000 }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const product = (await call('GET', '/products/test-wallet-product')).body!
      .data as { variants: { id: string }[] };
    expect(
      (
        await call('POST', '/cart', token, {
          variant_id: product.variants[0]!.id,
          quantity: 1,
        })
      ).status,
    ).toBeLessThan(300);
    const order = await call('POST', '/orders', token, {
      payment_method: 'wallet',
      email: 'wallet@test.local',
      accept_terms: true,
      idempotency_key: crypto.randomUUID(),
    });
    expect(order.status, JSON.stringify(order.body)).toBeLessThan(300);
    expect((order.body!.data as { next: { type: string } }).next.type).toBe(
      'paid',
    );
    const wallet = (await call('GET', '/wallet', token)).body!.data as {
      balance_satang: number;
      transactions: { reason: string }[];
    };
    expect(wallet.balance_satang).toBe(10000);
    // ใหม่ → เก่า: ซื้อ, หัก (ไม่มีหมายเหตุ), คืนเครดิต, หัก, เติมเงิน
    expect(wallet.transactions.map((t) => t.reason)).toEqual([
      'purchase',
      'adjust',
      'refund',
      'adjust',
      'topup',
    ]);

    // not enough balance → error, order cancelled, cart kept
    expect(
      (
        await call('POST', '/cart', token, {
          variant_id: product.variants[0]!.id,
          quantity: 1,
        })
      ).status,
    ).toBeLessThan(300);
    const poor = await call('POST', '/orders', token, {
      payment_method: 'wallet',
      email: 'wallet@test.local',
      accept_terms: true,
      idempotency_key: crypto.randomUUID(),
    });
    expect(poor.status).toBe(409);
    expect(
      ((await call('GET', '/cart', token)).body!.data as { count: number })
        .count,
    ).toBe(1);
    expect(
      (
        (await call('GET', '/wallet', token)).body!.data as {
          balance_satang: number;
        }
      ).balance_satang,
    ).toBe(10000);
  });

  it('products: toggle on sale / hidden, per-package toggle', async () => {
    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
    }[];
    const created = await call('POST', '/admin/products', adminToken, {
      category_id: cats[0]!.id,
      slug: 'toggle-product',
      name: 'สินค้าเปิดปิด',
      status: 'active',
      variants: [
        VARIANT,
        { ...VARIANT, code: 'm3', name: '3 เดือน', sale_price_satang: 25000 },
      ],
    });
    const id = (created.body!.data as { id: string }).id;
    expect((await call('GET', '/products/toggle-product')).status).toBe(200);

    const hide = await call(
      'PATCH',
      `/admin/products/${id}/status`,
      adminToken,
      { status: 'draft' },
    );
    expect(hide.status, JSON.stringify(hide.body)).toBe(200);
    expect((await call('GET', '/products/toggle-product')).status).toBe(404);
    expect(
      (
        await call('PATCH', `/admin/products/${id}/status`, adminToken, {
          status: 'archived',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call('PATCH', `/admin/products/${id}/status`, adminToken, {
          status: 'active',
        })
      ).status,
    ).toBe(200);

    const detail = (await call('GET', `/admin/products/${id}`, adminToken))
      .body!.data as { variants: { id: string }[] };
    const off = await call(
      'PATCH',
      `/admin/variants/${detail.variants[0]!.id}`,
      adminToken,
      { active: false },
    );
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const pub = (await call('GET', '/products/toggle-product')).body!.data as {
      variants: { id: string }[];
    };
    expect(pub.variants.map((v) => v.id)).not.toContain(detail.variants[0]!.id);
  });

  it('products: icon / app logo is saved, shown on the card and validated', async () => {
    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
    }[];
    const base = {
      category_id: cats[0]!.id,
      slug: 'icon-product',
      name: 'สินค้ามีโลโก้',
      status: 'active',
      variants: [VARIANT],
    };
    // ชื่อไอคอนผิดรูปแบบ (ไม่ใช่ชื่อจากชุดไอคอน) → 400
    expect(
      (
        await call('POST', '/admin/products', adminToken, {
          ...base,
          icon: '<script>',
        })
      ).status,
    ).toBe(400);
    const created = await call('POST', '/admin/products', adminToken, {
      ...base,
      icon: 'brand:netflix',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = (created.body!.data as { id: string }).id;
    const pub = (await call('GET', '/products/icon-product')).body!.data as {
      icon: string | null;
      category: { icon?: string | null } | null;
    };
    expect(pub.icon).toBe('brand:netflix');
    expect(pub.category).toHaveProperty('icon');
    const list = (await call('GET', '/products?q=สินค้ามีโลโก้')).body!.data as {
      slug: string;
      icon: string | null;
    }[];
    expect(list.find((p) => p.slug === 'icon-product')?.icon).toBe(
      'brand:netflix',
    );
    // ส่งค่าว่าง = เอาไอคอนออก (ใช้ไอคอนหมวดแทน)
    const cleared = await call('PATCH', `/admin/products/${id}`, adminToken, {
      ...base,
      icon: '',
    });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    const after = (await call('GET', '/products/icon-product')).body!.data as {
      icon: string | null;
    };
    expect(after.icon).toBeNull();
  });

  it('categories: hide / show from the list switch hides the category and its products', async () => {
    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
      slug: string;
    }[];
    const cat = cats[0]!;
    const inCat = (
      (await call('GET', `/products?category=${cat.slug}`)).body!.data as {
        slug: string;
      }[]
    )[0]!;
    expect(inCat).toBeTruthy();

    const hide = await call(
      'PATCH',
      `/admin/r/categories/${cat.id}/toggle`,
      adminToken,
      { field: 'active', value: false },
    );
    expect(hide.status, JSON.stringify(hide.body)).toBe(200);
    expect(
      ((await call('GET', '/categories')).body!.data as { id: string }[]).map(
        (c) => c.id,
      ),
    ).not.toContain(cat.id);
    const all = (await call('GET', '/products')).body!.data as {
      slug: string;
      cat?: unknown;
    }[];
    expect(all.map((p) => p.slug)).not.toContain(inCat.slug);
    expect(all[0]).not.toHaveProperty('cat');
    expect((await call('GET', `/products/${inCat.slug}`)).status).toBe(404);

    // ฟิลด์ที่ไม่ได้ตั้งเป็นสวิตช์ หรือค่าไม่ใช่ boolean → 400
    expect(
      (
        await call(
          'PATCH',
          `/admin/r/categories/${cat.id}/toggle`,
          adminToken,
          { field: 'name', value: false },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          'PATCH',
          `/admin/r/categories/${cat.id}/toggle`,
          adminToken,
          { field: 'active', value: 'no' },
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await call(
          'PATCH',
          `/admin/r/categories/${cat.id}/toggle`,
          adminToken,
          { field: 'active', value: true },
        )
      ).status,
    ).toBe(200);
    expect((await call('GET', `/products/${inCat.slug}`)).status).toBe(200);
  });

  it('images: logo and banner uploads replace and delete the old file', async () => {
    const b = browser();
    const webp = () =>
      new Blob([Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2])], {
        type: 'image/webp',
      });
    const exists = async (path: string) =>
      (
        await handleLocalSupabase(
          new Request(
            `${localSupabaseUrl()}/storage/v1/object/public/product-images/${path}`,
          ),
          false,
        )
      ).status === 200;
    async function upload(kind: string) {
      const res = await call('POST', '/admin/uploads', adminToken, {
        kind,
        content_type: 'image/webp',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const { path, token } = res.body!.data as { path: string; token: string };
      expect(
        (
          await b.storage
            .from('product-images')
            .uploadToSignedUrl(path, token, webp(), {
              contentType: 'image/webp',
            })
        ).error,
      ).toBeNull();
      return path;
    }
    const store = (logo: string | null) =>
      call('PUT', '/admin/settings/store', adminToken, {
        name: 'ร้าน',
        tagline: 't',
        logo_path: logo,
        favicon_path: null,
      });

    const logo1 = await upload('branding');
    expect(logo1).toMatch(/^branding\//);
    expect((await store(logo1)).status).toBe(200);
    const logo2 = await upload('branding');
    expect((await store(logo2)).status).toBe(200);
    expect(await exists(logo1)).toBe(false);
    expect(await exists(logo2)).toBe(true);

    const img1 = await upload('banner');
    const banner = await call('POST', '/admin/r/banners', adminToken, {
      title: 'โปร',
      placement: 'hero',
      image_path: img1,
    });
    expect(banner.status, JSON.stringify(banner.body)).toBe(201);
    const bannerId = (banner.body!.data as { id: string }).id;
    const img2 = await upload('banner');
    expect(
      (
        await call('PATCH', `/admin/r/banners/${bannerId}`, adminToken, {
          title: 'โปร',
          placement: 'hero',
          image_path: img2,
        })
      ).status,
    ).toBe(200);
    expect(await exists(img1)).toBe(false);
    expect(
      (await call('DELETE', `/admin/r/banners/${bannerId}`, adminToken)).status,
    ).toBe(204);
    expect(await exists(img2)).toBe(false);
  });

  it('publishes the seasonal and interactive effect settings to the storefront', async () => {
    const path = '/admin/settings/effects';
    const original = (await call('GET', path, adminToken)).body?.data;
    try {
      const effectSettings = {
        enabled: true,
        allow_customer: true,
        schedule: [
          {
            effect: 'christmas_tree',
            from: '12-15',
            to: '12-27',
            label: 'คริสต์มาส',
          },
        ],
      };
      const draftEffects = {
        ...effectSettings,
        manual_effect: 'krathong',
        floating: { enabled: true, effect: 'pets' },
        click: { enabled: true, effect: 'heart_pulse' },
        trail: { enabled: true, effect: 'butterflies' },
        scope: 'home',
        style: {
          palette: 'custom',
          color: '#b580de',
          size: 28,
          speed: 120,
          count: 24,
          opacity: 50,
          direction: 'diagonal',
          area: 'edges',
        },
      };
      const effects = await call(
        'PUT',
        '/admin/settings/effects',
        adminToken,
        draftEffects,
      );
      expect(effects.status, JSON.stringify(effects.body)).toBe(200);
      const selected = await call('GET', '/admin/settings/effects', adminToken);
      expect(selected.body?.data).toMatchObject(draftEffects);
      expect((await call('GET', '/storefront/settings')).body).toMatchObject({
        data: { effects: draftEffects },
      });
      expect(
        (
          await call('PUT', '/admin/settings/effects', adminToken, {
            ...draftEffects,
            style: {
              ...draftEffects.style,
              count: 999,
              color: 'url(https://example.com)',
            },
          })
        ).status,
      ).toBe(400);
    } finally {
      await call('PUT', path, adminToken, original);
    }
  });

  it('timeline, stats and the new settings (theme, effects, contact channels)', async () => {
    const feed = await call('GET', '/storefront/activity?limit=50');
    expect(feed.status, JSON.stringify(feed.body)).toBe(200);
    const items = feed.body!.data as {
      kind: string;
      actor_masked: string | null;
      title: string;
    }[];
    const purchases = items.filter((i) => i.kind === 'purchase');
    expect(purchases.length).toBeGreaterThan(0);
    for (const p of purchases) expect(p.actor_masked).toMatch(/\*\*\*/);
    expect(items.some((i) => i.kind === 'product_new')).toBe(true);

    const stats = await call('GET', '/storefront/stats');
    expect((stats.body!.data as { members: number }).members).toBeGreaterThan(
      1,
    );

    const theme = await call('PUT', '/admin/settings/theme', adminToken, {
      preset: 'night',
      primary: '#8b5cf6',
      accent: '#22d3ee',
      background: '#0f0d17',
      mode: 'dark',
      radius: 1,
    });
    expect(theme.status, JSON.stringify(theme.body)).toBe(200);
    // ตั้งค่าหน้าตา & การเคลื่อนไหว: ส่งบางช่องได้ ช่องที่เหลือใช้ค่าเริ่มต้น
    const ui = await call('PUT', '/admin/settings/ui', adminToken, {
      loader: 'nebula',
      toast_position: 'bottom-right',
      motion: 'calm',
      button_effect: 'shine',
      check_effect: 'bounce',
      menu_icon: 'offset',
      menu_motion: 'fold',
    });
    expect(ui.status, JSON.stringify(ui.body)).toBe(200);
    expect((await call('GET', '/settings')).body?.data).toMatchObject({
      settings: {
        ui: {
          loader: 'nebula',
          button_effect: 'shine',
          check_effect: 'bounce',
          menu_icon: 'offset',
          menu_motion: 'fold',
        },
      },
    });
    expect(
      (await call('PUT', '/admin/settings/ui', adminToken, { motion: 'wild' }))
        .status,
    ).toBe(400);
    const effectSettings = {
      enabled: true,
      allow_customer: true,
      schedule: [
        { effect: 'snow', from: '12-01', to: '12-31', label: 'หน้าหนาว' },
      ],
    };
    const effects = await call('PUT', '/admin/settings/effects', adminToken, {
      ...effectSettings,
      manual_effect: 'krathong',
    });
    expect(effects.status, JSON.stringify(effects.body)).toBe(200);
    const selected = await call('GET', '/admin/settings/effects', adminToken);
    expect(selected.body?.data).toMatchObject({
      ...effectSettings,
      manual_effect: 'krathong',
    });
    const reset = await call('PUT', '/admin/settings/effects', adminToken, {
      ...effectSettings,
      manual_effect: null,
    });
    expect(reset.status).toBe(200);
    expect(
      (await call('GET', '/admin/settings/effects', adminToken)).body?.data,
    ).toMatchObject({
      ...effectSettings,
      manual_effect: null,
    });
    expect(
      (
        await call('PUT', '/admin/settings/effects', adminToken, {
          enabled: true,
          allow_customer: true,
          schedule: [
            { effect: 'snow', from: '13-01', to: '12-31', label: 'x' },
          ],
        })
      ).status,
    ).toBe(400);
    const contact = await call('PUT', '/admin/settings/contact', adminToken, {
      hours: 'ทุกวัน',
      floating: true,
      channels: [
        {
          type: 'line',
          label: 'LINE',
          value: 'https://line.me/R/ti/p/@shop',
          enabled: true,
        },
        {
          type: 'discord',
          label: 'Discord',
          value: 'https://discord.gg/abc',
          icon: 'discord',
          enabled: true,
        },
      ],
    });
    expect(contact.status, JSON.stringify(contact.body)).toBe(200);
    const pub = (await call('GET', '/storefront/settings')).body!
      .data as Record<
      string,
      { mode?: string; schedule?: unknown[]; channels?: unknown[] }
    >;
    expect(pub.theme!.mode).toBe('dark');
    expect(pub.effects!.schedule).toHaveLength(1);
    expect(pub.contact!.channels).toHaveLength(2);
    const sections = (await call('GET', '/storefront/sections')).body!.data as {
      key: string;
    }[];
    expect(sections.map((s) => s.key)).toEqual(
      expect.arrayContaining([
        'live_ticker',
        'shop_stats',
        'activity_timeline',
      ]),
    );
  });

  it('visibility: features off block the API, maintenance pauses orders, reviews reply / pin / hide', async () => {
    const { db } = await import('../supabase.service');
    const features = (await call('GET', '/admin/settings/features', adminToken))
      .body!.data as Record<string, boolean>;
    expect(features.wallet).toBe(true); // migration เติมคีย์ใหม่ให้ร้านเดิม

    const off = await call('PUT', '/admin/settings/features', adminToken, {
      ...features,
      coupons: false,
      reviews: false,
      order_lookup: false,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const coupon = await call('POST', '/coupons/preview', undefined, {
      code: 'X',
      subtotal_satang: 1000,
    });
    expect(coupon.status).toBe(403);
    expect(coupon.body!.error!.code).toBe('feature_disabled');
    expect(
      (
        await call('POST', '/orders/lookup', undefined, {
          order_no: 'X',
          email: 'a@b.co',
        })
      ).status,
    ).toBe(403);
    expect((await call('GET', '/reviews')).body!.data).toEqual([]);
    expect(
      (await call('PUT', '/admin/settings/features', adminToken, features))
        .status,
    ).toBe(200);
    expect(
      (
        await call('POST', '/coupons/preview', undefined, {
          code: 'X',
          subtotal_satang: 1000,
        })
      ).status,
    ).not.toBe(403);

    // งดรับออเดอร์ → checkout 409 orders_paused
    const m = await call('PUT', '/admin/settings/maintenance', adminToken, {
      enabled: false,
      message: '',
      orders_paused: true,
      orders_message: 'พักร้าน 1 วัน',
    });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    const su = await browser().auth.signUp({
      email: 'paused@test.local',
      password: 'paused-pass-1',
    });
    const token = su.data.session!.access_token;
    const products = (await call('GET', '/products')).body!.data as {
      slug: string;
    }[];
    const p = (await call('GET', `/products/${products[0]!.slug}`)).body!
      .data as { requires_uid?: boolean; variants: { id: string }[] };
    await call('POST', '/cart', token, {
      variant_id: p.variants[0]!.id,
      quantity: 1,
      ...(p.requires_uid ? { player_uid: '123456789' } : {}),
    });
    const paused = await call('POST', '/orders', token, {
      payment_method: 'bank_transfer',
      email: 'paused@test.local',
      accept_terms: true,
      idempotency_key: crypto.randomUUID(),
    });
    expect(paused.status).toBe(409);
    expect(paused.body!.error!.message).toBe('พักร้าน 1 วัน');
    expect(
      (
        await call('PUT', '/admin/settings/maintenance', adminToken, {
          enabled: false,
          message: '',
          orders_paused: false,
          orders_message: '',
        })
      ).status,
    ).toBe(200);

    // รีวิว: ตอบกลับ ปักหมุด ซ่อน/แสดง
    const { data: item } = await db()
      .from('order_items')
      .select('id, variant:product_variants(product_id), order:orders(user_id)')
      .limit(1)
      .single();
    const it2 = item as unknown as {
      id: string;
      variant: { product_id: string };
      order: { user_id: string };
    };
    const { data: rv } = await db()
      .from('reviews')
      .insert({
        order_item_id: it2.id,
        product_id: it2.variant.product_id,
        user_id: it2.order.user_id,
        rating: 5,
        body: 'ดีมาก',
        status: 'published',
      })
      .select('id')
      .single();
    const id = (rv as { id: string }).id;
    expect(
      (
        await call('POST', `/admin/reviews/${id}/reply`, adminToken, {
          reply: 'ขอบคุณค่ะ',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call('PATCH', `/admin/reviews/${id}/pin`, adminToken, {
          pinned: true,
        })
      ).status,
    ).toBe(200);
    const pub = (await call('GET', '/reviews')).body!.data as {
      id: string;
      reply: string;
      pinned: boolean;
    }[];
    expect(pub[0]).toMatchObject({ id, reply: 'ขอบคุณค่ะ', pinned: true });
    expect(
      (
        await call('PATCH', `/admin/reviews/${id}/visibility`, adminToken, {
          status: 'rejected',
        })
      ).status,
    ).toBe(200);
    expect(
      ((await call('GET', '/reviews')).body!.data as { id: string }[]).map(
        (r) => r.id,
      ),
    ).not.toContain(id);
    const hidden = (
      await call('GET', '/admin/reviews?status=rejected', adminToken)
    ).body!.data as { id: string; pinned: boolean }[];
    expect(hidden.find((r) => r.id === id)?.pinned).toBe(false);
    expect(
      (
        await call('PATCH', `/admin/reviews/${id}/visibility`, adminToken, {
          status: 'published',
        })
      ).status,
    ).toBe(200);
  });

  it('worklist: made-to-order, pre-order queue auto-fulfils on restock, low stock — handled items drop off', async () => {
    type Section = {
      key: string;
      total: number;
      items: { id: string; href: string; status: string; title: string }[];
    };
    const work = async () =>
      (await call('GET', '/admin/worklist', adminToken)).body!
        .data as Section[];
    const sec = (list: Section[], key: string) =>
      list.find((x) => x.key === key)!;
    const counts = async () =>
      (await call('GET', '/admin/worklist/counts', adminToken)).body!.data as {
        made_to_order: number;
        preorder: number;
      };
    const before = await counts();

    const su = await browser().auth.signUp({
      email: 'work@test.local',
      password: 'work-pass-123',
    });
    const token = su.data.session!.access_token;
    expect((await call('GET', '/admin/worklist', token)).status).toBe(403); // ลูกค้าไม่เห็น
    await call(
      'POST',
      `/admin/customers/${su.data.user!.id}/balance`,
      adminToken,
      { delta_satang: 100000, note: 'ทดสอบ' },
    );

    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
    }[];
    const created = await call('POST', '/admin/products', adminToken, {
      category_id: cats[0]!.id,
      slug: 'work-product',
      name: 'สินค้างานค้าง',
      status: 'active',
      variants: [
        {
          code: 'mto',
          name: 'สั่งทำ',
          sale_price_satang: 5000,
          delivery_mode: 'manual',
          sale_type: 'made_to_order',
          lead_days_min: 1,
          lead_days_max: 3,
        },
        {
          code: 'pre',
          name: 'พรีออเดอร์',
          sale_price_satang: 5000,
          delivery_mode: 'inventory',
          sale_type: 'preorder',
          lead_days_max: 7,
        },
        {
          code: 'low',
          name: 'ใกล้หมด',
          sale_price_satang: 5000,
          delivery_mode: 'manual',
          stock_counter: 2,
          low_stock_threshold: 3,
        },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(
      (
        await call('POST', '/admin/products', adminToken, {
          category_id: cats[0]!.id,
          slug: 'bad-lead',
          name: 'x',
          status: 'draft',
          variants: [{ ...VARIANT, lead_days_min: 5, lead_days_max: 1 }],
        })
      ).status,
    ).toBe(400);

    const detail = (await call('GET', '/products/work-product')).body!.data as {
      variants: {
        id: string;
        code: string;
        sale_type: string;
        available: number | null;
      }[];
    };
    const v = Object.fromEntries(detail.variants.map((x) => [x.code, x]));
    expect(v.pre!.sale_type).toBe('preorder');
    expect(v.pre!.available).toBe(0);
    const listed = (await call('GET', '/products')).body!.data as {
      slug: string;
      sale_badge: string | null;
    }[];
    expect(listed.find((p) => p.slug === 'work-product')?.sale_badge).toBe(
      'preorder',
    );

    // พรีออเดอร์ของหมดก็สั่งได้ · สั่งทำไม่ใช้สต๊อก
    for (const id of [v.mto!.id, v.pre!.id])
      expect(
        (await call('POST', '/cart', token, { variant_id: id, quantity: 1 }))
          .status,
      ).toBeLessThan(300);
    const order = await call('POST', '/orders', token, {
      payment_method: 'wallet',
      email: 'work@test.local',
      accept_terms: true,
      idempotency_key: crypto.randomUUID(),
    });
    expect(order.status, JSON.stringify(order.body)).toBeLessThan(300);
    const orderId = (order.body!.data as { order_id: string }).order_id;
    const view = (await call('GET', `/admin/orders/${orderId}`, adminToken))
      .body!.data as {
      status: string;
      items: {
        id: string;
        delivery_note: string | null;
        variant?: { code?: string };
      }[];
    };
    expect(view.status).toBe('processing');
    expect(view.items.map((i) => i.delivery_note).sort()).toEqual([
      'made_to_order',
      'preorder',
    ]);

    let w = await work();
    const mtoItem = sec(w, 'made_to_order').items.find(
      (i) => i.href === `/admin/orders/${orderId}`,
    );
    expect(mtoItem?.status).toMatch(/กำหนดส่ง/);
    expect(
      sec(w, 'preorder').items.find((i) => i.id === v.pre!.id)?.status,
    ).toMatch(/รอคิว 1 ชิ้น · ต้องเติม 1/);
    expect(
      sec(w, 'to_deliver').items.some(
        (i) =>
          i.href === `/admin/orders/${orderId}` && /พรีออเดอร์/.test(i.status),
      ),
    ).toBe(true);
    expect(
      sec(w, 'low_stock').items.find((i) => i.id === v.low!.id)?.status,
    ).toBe('ใกล้หมด เหลือ 2 · ควรเติม');
    const mid = await counts();
    expect(mid.made_to_order).toBe(before.made_to_order + 1);
    expect(mid.preorder).toBe(before.preorder + 1);

    // ส่งของสั่งทำ → หายจากรายการ
    const mtoLine = view.items.find(
      (i) => i.delivery_note === 'made_to_order',
    )!;
    expect(
      (
        await call(
          'POST',
          `/admin/order-items/${mtoLine.id}/deliver`,
          adminToken,
          { secret: 'งานสั่งทำ' },
        )
      ).status,
    ).toBe(200);
    // เติมสต๊อกพรีออเดอร์ → ส่งให้คิวอัตโนมัติ → ออเดอร์ส่งครบ
    const imp = await call('POST', '/admin/inventory', adminToken, {
      variant_id: v.pre!.id,
      rows: [{ secret: 'acc-1' }, { secret: 'acc-2' }],
    });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body!.data).toMatchObject({ inserted: 2, fulfilled: 1 });
    expect(
      (
        (await call('GET', `/admin/orders/${orderId}`, adminToken)).body!
          .data as { status: string }
      ).status,
    ).toBe('delivered');
    // เติมตัวนับสต๊อก → หายจากใกล้หมด
    expect(
      (
        await call(
          'PUT',
          `/admin/variants/${v.low!.id}/stock-counter`,
          adminToken,
          { value: 20 },
        )
      ).status,
    ).toBe(200);

    w = await work();
    expect(
      sec(w, 'made_to_order').items.some(
        (i) => i.href === `/admin/orders/${orderId}`,
      ),
    ).toBe(false);
    expect(sec(w, 'preorder').items.some((i) => i.id === v.pre!.id)).toBe(
      false,
    );
    expect(
      sec(w, 'to_deliver').items.some(
        (i) => i.href === `/admin/orders/${orderId}`,
      ),
    ).toBe(false);
    expect(sec(w, 'low_stock').items.some((i) => i.id === v.low!.id)).toBe(
      false,
    );
    expect(
      sec(w, 'best_sellers').items.some((i) => i.title.includes('สินค้างานค้าง')),
    ).toBe(true);
    const after = await counts();
    expect(after.made_to_order).toBe(before.made_to_order);
    expect(after.preorder).toBe(before.preorder);
  });

  // ดันสินค้าค้างสต๊อก (migrations/20261213000100_clearance.sql + products/clearance.ts)
  it('stock push: stock left past midnight is flagged, recommended and auto-discounted at the real order price', async () => {
    const { db } = await import('../supabase.service');
    const settings = {
      enabled: true,
      min_units: 3,
      discount_percent: 20,
      title: 'ของพร้อมส่ง',
      subtitle: '',
      badge: 'ป้ายทดสอบ',
      max_items: 8,
    };
    const put = (v: object) =>
      call('PUT', '/admin/settings/stock_push', adminToken, v);
    expect((await put(settings)).status).toBe(200);
    expect((await put({ ...settings, discount_percent: 95 })).status).toBe(400);

    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
    }[];
    const created = await call('POST', '/admin/products', adminToken, {
      category_id: cats[0]!.id,
      slug: 'stuck-product',
      name: 'สินค้าค้างทดสอบ',
      status: 'active',
      variants: [
        // ค้าง (เติมเมื่อวาน) → ลด 20%
        {
          code: 'old',
          name: 'ของเก่า',
          sale_price_satang: 10000,
          cost_price_satang: 1000,
          delivery_mode: 'inventory',
        },
        // เติมวันนี้ → ยังไม่นับว่าค้าง
        {
          code: 'new',
          name: 'ของใหม่',
          sale_price_satang: 10000,
          delivery_mode: 'inventory',
        },
        // ตัวนับสต๊อก ต้นทุนสูง → ลดได้ไม่ต่ำกว่าต้นทุน
        {
          code: 'cnt',
          name: 'ตัวนับ',
          sale_price_satang: 10000,
          cost_price_satang: 9500,
          delivery_mode: 'manual',
        },
        // ราคาลดมีเศษสตางค์ → ปัดลงเป็นบาทเต็ม (4900 ลด 20% = 3920 → 3900)
        {
          code: 'odd',
          name: 'ราคาเศษ',
          sale_price_satang: 4900,
          delivery_mode: 'manual',
        },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    type V = {
      id: string;
      code: string;
      sale_price_satang: number;
      original_price_satang: number | null;
      clearance?: boolean;
    };
    const detail = async () =>
      Object.fromEntries(
        (
          (await call('GET', '/products/stuck-product')).body!.data as {
            variants: V[];
          }
        ).variants.map((x) => [x.code, x]),
      );
    let v = await detail();
    for (const code of ['old', 'new'])
      expect(
        (
          await call('POST', '/admin/inventory', adminToken, {
            variant_id: v[code]!.id,
            rows: Array.from({ length: 5 }, (_, i) => ({
              secret: `${code}-${i}`,
            })),
          })
        ).status,
      ).toBe(201);
    for (const code of ['cnt', 'odd'])
      await call(
        'PUT',
        `/admin/variants/${v[code]!.id}/stock-counter`,
        adminToken,
        { value: 10 },
      );
    // เพิ่งเติมวันนี้ทั้งหมด → ยังไม่ค้าง
    expect(Object.values(await detail()).some((x) => x.clearance)).toBe(false);

    // ย้อนเวลาเติมของ old และ cnt ไปเมื่อวาน (= เลยเที่ยงคืนแล้วยังขายไม่หมด)
    const yesterday = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await db()
      .from('inventory')
      .update({ created_at: yesterday })
      .eq('variant_id', v.old!.id);
    await db()
      .from('product_variants')
      .update({ restocked_at: yesterday })
      .in('id', [v.cnt!.id, v.odd!.id]);

    v = await detail();
    expect(v.old).toMatchObject({
      sale_price_satang: 8000,
      original_price_satang: 10000,
      clearance: true,
    });
    expect(v.new).toMatchObject({ sale_price_satang: 10000, clearance: false });
    expect(v.cnt).toMatchObject({ sale_price_satang: 9500, clearance: true });
    expect(v.odd).toMatchObject({ sale_price_satang: 3900, clearance: true });

    // หน้าร้าน: ป้ายบนการ์ด + Section แนะนำ
    const listed = (await call('GET', '/products?pageSize=48')).body!.data as {
      slug: string;
      clearance_badge?: string | null;
      from_price_satang: number;
    }[];
    expect(listed.find((p) => p.slug === 'stuck-product')).toMatchObject({
      clearance_badge: 'ป้ายทดสอบ',
      from_price_satang: 3900, // ราคาเริ่มต้น = แพ็กเกจถูกสุดหลังลด (odd)
      to_price_satang: 10000,
      stock_total: null, // มีทั้งของในคลังและแพ็กเกจแบบนับจำนวน
    });
    const home = (await call('GET', '/storefront/home')).body!.data as {
      clearance: { slug: string }[];
    };
    expect(home.clearance.map((p) => p.slug)).toContain('stuck-product');

    // หลังบ้าน: แจ้งเตือนใน Dashboard + ป้ายเมนู
    const work = (await call('GET', '/admin/worklist', adminToken)).body!
      .data as { key: string; items: { id: string; status: string }[] }[];
    const stuck = work.find((s) => s.key === 'stuck_stock')!;
    expect(stuck.items.find((i) => i.id === v.old!.id)?.status).toBe(
      'ค้าง 5 ชิ้น',
    );
    expect(stuck.items.some((i) => i.id === v.new!.id)).toBe(false);
    const counts = (await call('GET', '/admin/worklist/counts', adminToken))
      .body!.data as { stuck_stock: number };
    expect(counts.stuck_stock).toBeGreaterThanOrEqual(2);

    // ตะกร้าและราคาจริงตอนสั่งซื้อ = ราคาลด
    const su = await browser().auth.signUp({
      email: 'stuck@test.local',
      password: 'stuck-pass-123',
    });
    const token = su.data.session!.access_token;
    await call(
      'POST',
      `/admin/customers/${su.data.user!.id}/balance`,
      adminToken,
      {
        delta_satang: 100000,
        note: 'ทดสอบ',
      },
    );
    const cart = await call('POST', '/cart', token, {
      variant_id: v.old!.id,
      quantity: 2,
    });
    expect(
      (cart.body!.data as { subtotal_satang: number }).subtotal_satang,
    ).toBe(16000);
    const order = await call('POST', '/orders', token, {
      payment_method: 'wallet',
      email: 'stuck@test.local',
      accept_terms: true,
      idempotency_key: crypto.randomUUID(),
    });
    expect(order.status, JSON.stringify(order.body)).toBeLessThan(300);
    const orderId = (order.body!.data as { order_id: string }).order_id;
    const { data: row } = await db()
      .from('orders')
      .select('amount_satang, items:order_items(unit_price_satang)')
      .eq('id', orderId)
      .single();
    expect(row).toMatchObject({
      amount_satang: 16000,
      items: [{ unit_price_satang: 8000 }],
    });

    // ปิดดันหน้าร้าน → ราคากลับปกติ แต่หลังบ้านยังแจ้งเตือน
    expect((await put({ ...settings, enabled: false })).status).toBe(200);
    expect((await detail()).old).toMatchObject({
      sale_price_satang: 10000,
      clearance: false,
    });
    expect(
      (
        (await call('GET', '/storefront/home')).body!.data as {
          clearance: unknown[];
        }
      ).clearance,
    ).toEqual([]);
    const still = (await call('GET', '/admin/worklist', adminToken)).body!
      .data as { key: string; items: { id: string }[] }[];
    expect(
      still
        .find((s) => s.key === 'stuck_stock')!
        .items.some((i) => i.id === v.old!.id),
    ).toBe(true);
  });

  // ช่องทางขาย (modules/channels): เปิด/ปิดโหมด, หน้าแรก, สินค้าแยกตามชนิด (เกม/ฟอนต์)
  it('channels: admin turns modes on/off, picks home, and each catalog lists only its kind', async () => {
    type Ch = { home: string; items: { key: string; kind: string | null }[] };
    const list = async () => (await call('GET', '/channels')).body!.data as Ch;
    // ค่าเริ่มต้นจาก migration: ฟอนต์ปิด ที่เหลือเปิด
    let ch = await list();
    expect(ch.home).toBe('shop');
    expect(ch.items.map((c) => c.key)).toEqual([
      'shop', 'topup', 'games', 'line-stickers',
    ]);
    expect((await call('GET', '/channels/fonts/products')).status).toBe(403);
    expect((await call('GET', '/channels/nope/products')).status).toBe(404);
    expect((await call('GET', '/channels/topup/products')).status).toBe(404); // ไม่ใช่แคตตาล็อก

    // ตรวจค่าที่ส่งมา: หน้าแรกต้องเป็น key ที่มีจริง
    const put = (v: object) =>
      call('PUT', '/admin/settings/channels', adminToken, v);
    expect((await put({ home: 'casino' })).status).toBe(400);
    expect(
      (
        await put({
          home: 'fonts',
          shop: true,
          topup: true,
          games: true,
          fonts: true,
        })
      ).status,
    ).toBe(200);
    ch = await list();
    expect(ch.home).toBe('fonts');
    expect(ch.items.find((c) => c.key === 'fonts')!.kind).toBe('font');

    // สินค้าฟอนต์ไปโผล่เฉพาะช่องทางฟอนต์
    const cats = (await call('GET', '/categories')).body!.data as {
      id: string;
    }[];
    const created = await call('POST', '/admin/products', adminToken, {
      category_id: cats[0]!.id,
      slug: 'thai-font-test',
      name: 'ฟอนต์ไทยทดสอบ',
      kind: 'font',
      status: 'active',
      variants: [
        {
          code: 'personal',
          name: 'ใช้ส่วนตัว',
          sale_price_satang: 19900,
          delivery_mode: 'manual',
          stock_counter: 100,
        },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const slugs = async (path: string) =>
      ((await call('GET', path)).body!.data as { slug: string }[]).map(
        (p) => p.slug,
      );
    expect(await slugs('/channels/fonts/products')).toEqual(['thai-font-test']);
    expect(await slugs('/channels/games/products')).not.toContain(
      'thai-font-test',
    );
    expect(await slugs('/products?kind=font')).toEqual(['thai-font-test']);

    // ปิดระบบกระเป๋าเงิน → ช่องทางเติมเงินหายตาม · ปิดช่องทางหน้าแรก → กลับไปร้านค้า
    const features = (await call('GET', '/admin/settings/features', adminToken))
      .body!.data as Record<string, boolean>;
    await call('PUT', '/admin/settings/features', adminToken, {
      ...features,
      wallet: false,
    });
    await put({
      home: 'fonts',
      shop: true,
      topup: true,
      games: true,
      fonts: false,
      'line-stickers': false,
    });
    ch = await list();
    expect(ch.home).toBe('shop');
    expect(ch.items.map((c) => c.key)).toEqual(['shop', 'games']);
    expect((await call('GET', '/line-stickers')).status).toBe(403);
    await call('PUT', '/admin/settings/features', adminToken, features);
  });

  // ใบกำกับภาษีจากการเติมเงิน (modules/invoices/tax.service.ts): ≥ 1,000 บาท → ขอแล้วออกอัตโนมัติ
  it('tax invoice: top-ups of 1,000+ only, automatic issue, owner-only access', async () => {
    const b = browser();
    const su = await b.auth.signUp({
      email: 'taxbuyer@test.local',
      password: 'tax-pass-1',
    });
    const token = su.data.session!.access_token;
    const other = (
      await browser().auth.signUp({
        email: 'taxother@test.local',
        password: 'tax-pass-2',
      })
    ).data.session!.access_token;

    // เปิดออกใบกำกับ (ร้านจด VAT) ยอดขั้นต่ำเริ่มต้น 1,000 บาท
    const tax = (await call('GET', '/admin/settings/tax', adminToken)).body!
      .data as Record<string, unknown>;
    expect(
      (
        await call('PUT', '/admin/settings/tax', adminToken, {
          ...tax,
          vat_registered: true,
          seller_name: 'บริษัท วารินซ์ซิฟาย จำกัด',
          seller_tax_id: '0105567051084',
          seller_branch: 'สำนักงานใหญ่',
          seller_address: '717/55 กรุงเทพมหานคร 10510',
        })
      ).status,
    ).toBe(200);

    // เติมเงิน 2 รายการด้วยสลิป: 1,000 บาท (ขอได้) และ 500 บาท (ขอไม่ได้)
    const topupIds: string[] = [];
    for (const amount of [100000, 50000]) {
      const up = await call('POST', '/wallet/topups/upload', token, {
        content_type: 'image/png',
      });
      const { path, token: t } = up.body!.data as {
        path: string;
        token: string;
      };
      await b.storage.from('payment-slips').uploadToSignedUrl(
        path,
        t,
        new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, amount % 7])], {
          type: 'image/png',
        }),
        { contentType: 'image/png' },
      );
      const res = await call('POST', '/wallet/topups', token, {
        amount_satang: amount,
        storage_path: path,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = (res.body!.data as { id: string }).id;
      topupIds.push(id);
      await call('POST', '/admin/wallet/topups/review', adminToken, {
        topup_id: id,
        decision: 'approve',
        trans_ref: `TAX-FIXTURE-${amount}`,
        receiver_account: FIXTURE_BANK,
        verified_amount_satang: amount,
        transferred_at: new Date().toISOString(),
      });
    }
    const [big, small] = topupIds as [string, string];

    const receipts = (await call('GET', '/receipts', token)).body!.data as {
      id: string;
      source: string;
      receipt_no: string;
    }[];
    expect(receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: big, source: 'topup' }),
        expect.objectContaining({ id: small, source: 'topup' }),
      ]),
    );
    const receiptLink = await call('GET', `/receipts/topup/${big}/pdf`, token);
    expect(receiptLink.status, JSON.stringify(receiptLink.body)).toBe(200);
    const receiptDownload = await handleLocalSupabase(
      new Request((receiptLink.body!.data as { url: string }).url),
      false,
    );
    expect(receiptDownload.status).toBe(200);
    expect(
      new TextDecoder().decode(
        (await receiptDownload.arrayBuffer()).slice(0, 5),
      ),
    ).toBe('%PDF-');
    expect(
      (await call('GET', `/receipts/topup/${big}/pdf`, other)).status,
    ).toBe(404);
    expect(
      (await call('POST', `/receipts/topup/${big}/email`, token, {})).status,
    ).toBe(422);

    const eligible = (await call('GET', '/tax/eligible', token)).body!.data as {
      enabled: boolean;
      topups: { id: string }[];
    };
    expect(eligible.enabled).toBe(true);
    expect(eligible.topups.map((t) => t.id)).toEqual([big]);

    const form = {
      buyer_type: 'company',
      buyer_name: 'บริษัท ลูกค้า จำกัด',
      buyer_tax_id: '1234567890121',
      branch_type: 'head',
      buyer_address: '99/1 ถนนทดสอบ กรุงเทพฯ 10110',
      email: 'taxbuyer@test.local',
      phone: '0822871698',
      save_profile: true,
    };
    expect(
      (await call('POST', '/tax/requests', token, { ...form, topup_id: small }))
        .status,
    ).toBe(422);
    // รายการเติมเงินของคนอื่น = ไม่พบ (กัน IDOR)
    expect(
      (await call('POST', '/tax/requests', other, { ...form, topup_id: big }))
        .status,
    ).toBe(404);
    const created = await call('POST', '/tax/requests', token, {
      ...form,
      topup_id: big,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const req = created.body!.data as {
      id: string;
      status: string;
      amount_satang: number;
      suggested_item: string;
      invoice_id: string;
    };
    expect(req).toMatchObject({
      status: 'approved',
      amount_satang: 100000,
      suggested_item: 'digital_services', // ยังไม่ได้ใช้เงินซื้ออะไร
    });
    expect(req.invoice_id).toBeTruthy();
    expect(
      (await call('POST', '/tax/requests', token, { ...form, topup_id: big }))
        .status,
    ).toBe(409);
    // ข้อมูลภาษีบันทึกไว้ใช้ครั้งหน้า
    expect(
      ((await call('GET', '/tax/profiles', token)).body!.data as unknown[])
        .length,
    ).toBe(1);

    // ออกเอกสารทันทีหลังยื่นครบแล้ว ไม่ต้องรอแอดมินอนุมัติ
    const invoice_id = req.invoice_id;
    expect(
      (
        await call('POST', `/admin/tax/requests/${req.id}/review`, adminToken, {
          decision: 'approve',
        })
      ).status,
    ).toBe(409);

    const inv = await call('GET', `/tax/invoices/${invoice_id}`, token);
    expect(inv.status).toBe(200);
    expect(inv.body!.data).toMatchObject({
      buyer_name: 'บริษัท ลูกค้า จำกัด',
      buyer_branch: 'สำนักงานใหญ่',
      total_satang: 100000,
      vat_satang: 6542, // 1,000 บาทรวม VAT 7% → VAT 65.42
      subtotal_satang: 93458,
      lines: [
        {
          name: 'Digital Services',
          quantity: 1,
          unit_price_satang: 100000,
        },
      ],
    });
    expect(
      (await call('GET', `/tax/invoices/${invoice_id}`, other)).status,
    ).toBe(404);

    // สร้าง PDF จริงเก็บใน bucket ส่วนตัว โดยไม่ส่งอีเมลอัตโนมัติ
    const ldb = await localDb();
    const pdfRow = async (id: string) =>
      (
        await ldb.query<{
          pdf_path: string | null;
          pdf_attempts: number;
          pdf_error: string | null;
        }>(
          'select pdf_path, pdf_attempts, pdf_error from public.tax_invoices where id = $1',
          [id],
        )
      ).rows[0]!;
    expect((await pdfRow(invoice_id)).pdf_path).toMatch(
      /^[0-9a-f-]{36}\/[A-Z]+\d{4}-\d{6}\.pdf$/,
    );
    const pdfLink = await call('GET', `/tax/invoices/${invoice_id}/pdf`, token);
    expect(pdfLink.status, JSON.stringify(pdfLink.body)).toBe(200);
    const link = pdfLink.body!.data as {
      url: string;
      filename: string;
      expires_in: number;
    };
    expect(link.expires_in).toBe(300);
    expect(link.filename).toMatch(/\.pdf$/);
    const file = await handleLocalSupabase(new Request(link.url), false);
    expect(file.status).toBe(200);
    expect(
      new TextDecoder().decode((await file.arrayBuffer()).slice(0, 5)),
    ).toBe('%PDF-');
    expect(
      (await call('POST', `/tax/invoices/${invoice_id}/email`, token, {}))
        .status,
    ).toBe(422);
    // คนอื่นขอลิงก์ไม่ได้ · ไม่มีลิงก์ = เปิดไฟล์ใน bucket ส่วนตัวตรง ๆ ไม่ได้
    expect(
      (await call('GET', `/tax/invoices/${invoice_id}/pdf`, other)).status,
    ).toBe(404);
    expect(
      (
        await handleLocalSupabase(
          new Request(
            link.url.replace(/\?.*$/, '').replace('/sign/', '/public/'),
          ),
          false,
        )
      ).status,
    ).toBe(404);
    // งานเบื้องหลัง: มีไฟล์แล้ว + ยังไม่ตั้งค่าอีเมล → ไม่สร้างซ้ำทุกรอบ
    const { runJob } = await import('../../jobs');
    expect(await runJob('tax-invoice-pdf')).toMatchObject({
      pdf_only: 0,
      failed: 0,
    });
    // แอดมินกดส่งซ้ำตอนยังไม่ตั้งค่าอีเมล → แจ้งชัด ๆ (ไฟล์ยังอยู่)
    const resend = await call(
      'POST',
      `/admin/tax/requests/${req.id}/resend`,
      adminToken,
    );
    expect(resend.status).toBe(422);
    expect(resend.body!.error!.message).toContain('ยังไม่ได้ตั้งค่าอีเมล');

    const mine = (await call('GET', '/tax/requests', token)).body!.data as {
      status: string;
      invoice_no: string | null;
    }[];
    expect(mine[0]!.status).toBe('approved');
    expect(mine[0]!.invoice_no).toMatch(/^[A-Z]+\d{4}-\d{6}$/);
    // ยกเลิกหลังอนุมัติไม่ได้
    expect(
      (await call('POST', `/tax/requests/${req.id}/cancel`, token)).status,
    ).toBe(409);
    // คนทั่วไปเข้าคิวหลังบ้านไม่ได้
    expect((await call('GET', '/admin/tax/requests', token)).status).toBe(403);

    // ยกเลิกใบกำกับที่ออกแล้ว (migration 20261224000100_tax_invoice_void.sql)
    const voidUrl = `/admin/tax/requests/${req.id}/void`;
    expect(
      (await call('POST', voidUrl, token, { reason: 'ลูกค้าลองเอง' })).status,
    ).toBe(403);
    expect(
      (await call('POST', voidUrl, adminToken, { reason: '' })).status,
    ).toBe(400);
    const voided = await call('POST', voidUrl, adminToken, {
      reason: 'ชื่อบริษัทผิด ลูกค้าขอแก้',
    });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    // ยังไม่ตั้ง RESEND_API_KEY ในเทสต์ → ไม่ได้ส่งอีเมล แต่ยกเลิกสำเร็จ
    expect(voided.body!.data).toMatchObject({
      status: 'voided',
      invoice_no: mine[0]!.invoice_no,
      emailed: false,
    });
    // ยกเลิกซ้ำไม่ได้ · ลูกค้าเปิดใบเดิมไม่ได้แล้ว · ใบเดิมยังอยู่ในฐานข้อมูลพร้อมเหตุผล
    expect(
      (await call('POST', voidUrl, adminToken, { reason: 'ซ้ำ' })).status,
    ).toBe(409);
    expect(
      (await call('GET', `/tax/invoices/${invoice_id}`, token)).status,
    ).toBe(404);
    const { rows: kept } = await (
      await localDb()
    ).query<{
      invoice_no: string;
      void_reason: string;
      voided_at: string | null;
    }>(
      'select invoice_no, void_reason, voided_at from public.tax_invoices where id = $1',
      [invoice_id],
    );
    expect(kept[0]).toMatchObject({
      invoice_no: mine[0]!.invoice_no,
      void_reason: 'ชื่อบริษัทผิด ลูกค้าขอแก้',
    });
    expect(kept[0]!.voided_at).not.toBeNull();
    const afterVoid = (await call('GET', '/tax/requests', token)).body!
      .data as { id: string; status: string; admin_note: string | null }[];
    expect(afterVoid.find((r) => r.id === req.id)).toMatchObject({
      status: 'voided',
      admin_note: 'ชื่อบริษัทผิด ลูกค้าขอแก้',
    });
    expect(
      (await call('GET', '/admin/tax/requests?status=voided', adminToken))
        .status,
    ).toBe(200);

    // ขอใหม่จากรายการเติมเงินเดิมได้ → ระบบออกเลขที่ใหม่อัตโนมัติ
    const again = await call('POST', '/tax/requests', token, {
      ...form,
      buyer_name: 'บริษัท ลูกค้าใหม่ จำกัด',
      topup_id: big,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    const reissue = again.body!.data as { id: string; invoice_id: string };
    const reId = reissue.id;
    const latest = (await call('GET', '/tax/requests', token)).body!.data as {
      id: string;
      invoice_no: string | null;
    }[];
    const newNo = latest.find((r) => r.id === reId)!.invoice_no;
    expect(newNo).toMatch(/^[A-Z]+\d{4}-\d{6}$/);
    expect(newNo).not.toBe(mine[0]!.invoice_no);

    // ใบที่ยกเลิกแล้วขอลิงก์ PDF ไม่ได้
    expect(
      (await call('GET', `/tax/invoices/${invoice_id}/pdf`, token)).status,
    ).toBe(404);

    // สร้าง/เก็บ PDF ล้มเหลว (ให้ bucket รับแต่รูป) → ลองได้ 3 ครั้ง แล้วหยุด + แจ้งแอดมินในเว็บ
    const newInvoice = reissue.invoice_id;
    await ldb.query(
      "update storage.buckets set allowed_mime_types = array['image/png'] where id = 'tax-invoices'",
    );
    await ldb.query(
      'update public.tax_invoices set pdf_path = null where id = $1',
      [newInvoice],
    );
    for (let i = 1; i <= 3; i++) {
      expect(await runJob('tax-invoice-pdf')).toMatchObject({ failed: 1 });
      expect((await pdfRow(newInvoice)).pdf_attempts).toBe(i);
    }
    expect((await pdfRow(newInvoice)).pdf_error).toContain(
      'อัปโหลด PDF ไม่สำเร็จ',
    );
    expect(await runJob('tax-invoice-pdf')).toMatchObject({ failed: 0 }); // ครบ 3 ครั้ง ไม่ลองเองอีก
    const { rows: alerts } = await ldb.query<{ title: string }>(
      "select title from public.notifications where type = 'tax_invoice_failed'",
    );
    expect(alerts.length).toBeGreaterThan(0);
    expect(alerts[0]!.title).toContain(newNo!);
    // คำขอไม่ค้างที่ generating
    expect(
      (
        await ldb.query<{ status: string }>(
          'select status from public.tax_requests where id = $1',
          [reId],
        )
      ).rows[0]!.status,
    ).toBe('approved');
    // แก้ปัญหาแล้วแอดมินกดส่งซ้ำ → นับครั้งใหม่ สร้างไฟล์ได้ (ยังไม่ตั้งค่าอีเมลในเทสต์ = 422 แต่มีไฟล์แล้ว)
    await ldb.query(
      "update storage.buckets set allowed_mime_types = array['application/pdf'] where id = 'tax-invoices'",
    );
    expect(
      (await call('POST', `/admin/tax/requests/${reId}/resend`, adminToken))
        .status,
    ).toBe(422);
    expect(await pdfRow(newInvoice)).toMatchObject({
      pdf_attempts: 0,
      pdf_error: null,
    });
    expect((await pdfRow(newInvoice)).pdf_path).not.toBeNull();
  });

  it('game top-up via wePAY: import, wallet order, confirmed callback, auto refund on failure', async () => {
    // ---- wePAY จำลอง (ดัก fetch เฉพาะโดเมน wepay.test) ----
    const { clearWepayCatalogCache } =
      await import('../../modules/game-topup/wepay.client');
    const { handleWepayCallback } =
      await import('../../modules/game-topup/wepay.callback');
    const SECRET = 'test-callback-secret-1234567890';
    const saved = { ...process.env };
    Object.assign(process.env, {
      WEPAY_USERNAME: 'shop',
      WEPAY_PASSWORD: 'pw',
      WEPAY_CALLBACK_SECRET: SECRET,
      WEPAY_API_URL: 'https://wepay.test',
    });
    clearWepayCatalogCache();
    const paid: Record<string, string>[] = [];
    const txnStatus = new Map<string, { dest: string; status: string }>();
    let nextTxn = 5000;
    const catalog = {
      data: {
        gtopup: [
          {
            company_id: 'ROV-M',
            company_name: 'RoV Mobile',
            denomination: [
              {
                price: 10,
                description: '<b>10 บาท</b> ได้รับ 11 คูปอง</small>',
                product_availability: true,
              },
              {
                price: 90.02,
                description: '<b>Pass</b> 90 บาท',
                product_availability: true,
              },
            ],
            gameservers: [],
            refs_format: { ref1: '/^\\d{5,20}$/' },
          },
          {
            company_id: 'GENSHIN',
            company_name: 'Genshin Impact',
            denomination: [
              {
                price: 35,
                description: '60 Crystals',
                product_availability: true,
              },
            ],
            gameservers: [{ value: 'AS', name: 'Asia' }],
            refs_format: { ref1: '/^[1-9]{1}[0-9]{1,9} [A-Z]{2}$/' },
          },
        ],
      },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://wepay.test')) return realFetch(input, init);
      if (url.includes('comp_export')) return Response.json(catalog);
      const form = new URLSearchParams(String(init?.body ?? ''));
      expect(form.get('username')).toBe('shop');
      if (form.get('type') === 'balance_inquiry')
        return Response.json({
          code: '00000',
          ledger_balance: '1234.50',
          available_balance: 1234.5,
        });
      if (form.get('type') === 'get_output') {
        const t = txnStatus.get(form.get('transaction_id') ?? '');
        if (!t || t.status === '0') return Response.json({ code: '30004' });
        return Response.json({
          code: '00000',
          output: `dest_ref=${t.dest}&transaction_id=${form.get('transaction_id')}&sms=ok&status=${t.status}&operator_trxnsid=X1`,
        });
      }
      paid.push(Object.fromEntries(form.entries()));
      if ((form.get('pay_to_ref1') ?? '').startsWith('99999'))
        return Response.json({ code: '30009' });
      // ยอดเงิน wePAY ไม่พอ → งานค้างให้ทีมงานตรวจ (ระยะ 2: แจ้งเตือน)
      if ((form.get('pay_to_ref1') ?? '').startsWith('88888'))
        return Response.json({ code: '30005' });
      const txn = String(nextTxn++);
      txnStatus.set(txn, { dest: form.get('dest_ref')!, status: '0' });
      return Response.json({
        code: '00000',
        transaction_id: Number(txn),
        bill_id: 1,
        balance: 100,
      });
    }) as typeof fetch;
    const callback = (query: string, body: Record<string, string>) =>
      handleWepayCallback(
        new Request(`http://localhost:3001/api/webhooks/wepay?${query}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(body).toString(),
        }),
      ).then(async (r) => ({ status: r.status, text: await r.text() }));

    type ReportSums = {
      succeeded: number;
      refunded: number;
      pending: number;
      revenue_satang: number;
      cost_satang: number;
      refunded_satang: number;
      profit_satang: number;
    };
    const report = async () =>
      (await call('GET', '/admin/game-topup/report?days=7', adminToken)).body!
        .data as {
        days: number;
        totals: ReportSums;
        by_kind: Record<string, ReportSums>;
      };
    // เปิด Telegram ชั่วคราว เพื่อดูว่างานค้างตรวจ/ยอด wePAY ต่ำเข้าคิวแจ้งเตือนจริง (ไม่มี token = ไม่ได้ส่งออกไปจริง)
    {
      const database = await localDb();
      await database.query(
        `update public.store_settings set value = value || '{"enabled": true, "chat_id": "-1001", "on_game_review": true, "on_wepay_balance": true}'::jsonb where key = 'telegram'`,
      );
    }
    const before = await report();
    try {
      const categories = (await call('GET', '/categories')).body!.data as {
        id: string;
      }[];
      // ---- หลังบ้าน: ดูรายชื่อเกมจาก wePAY แล้วนำเข้า ----
      const cat = (await call('GET', '/admin/game-topup/catalog', adminToken))
        .body!.data as {
        company_id: string;
        needs_server: boolean;
      }[];
      expect(cat.map((g) => [g.company_id, g.needs_server])).toEqual([
        ['ROV-M', false],
        ['GENSHIN', true],
      ]);
      expect(
        (
          await call('POST', '/admin/game-topup/import', adminToken, {
            company_id: 'ROV-M',
          })
        ).status,
      ).toBe(400); // ครั้งแรกต้องเลือกหมวด
      const imported = await call(
        'POST',
        '/admin/game-topup/import',
        adminToken,
        {
          company_id: 'ROV-M',
          category_id: categories[0]!.id,
          status: 'active',
          markup_percent: 5,
        },
      );
      expect(imported.status, JSON.stringify(imported.body)).toBe(200);
      expect(imported.body!.data).toMatchObject({
        slug: 'topup-rov-m',
        packages: 2,
      });

      // ยังไม่เปิดขายจริง → หน้าร้านเห็นเกมแต่สั่งไม่ได้
      const game = (await call('GET', '/game-topup/games/topup-rov-m')).body!
        .data as {
        live: boolean;
        needs_server: boolean;
        packages: { variant_id: string; name: string; price_satang: number }[];
      };
      expect(game.live).toBe(false);
      expect(game.needs_server).toBe(false);
      expect(game.packages.map((p) => p.price_satang)).toEqual([1050, 9453]); // ทุน + 5% ปัดขึ้น
      expect(game.packages[0]!.name).toBe('10 บาท ได้รับ 11 คูปอง');

      const { data: signup } = await browser().auth.signUp({
        email: 'gamer@test.local',
        password: 'gamer-pass-123',
      });
      const token = signup.session!.access_token;
      const database = await localDb();
      await database.query(
        'update public.profiles set balance_satang = 5000 where id = $1',
        [signup.user!.id],
      );
      const balance = async () =>
        Number(
          (
            await database.query<{ b: string }>(
              'select balance_satang as b from public.profiles where id = $1',
              [signup.user!.id],
            )
          ).rows[0]!.b,
        );
      const order = (uid: string, key = crypto.randomUUID()) =>
        call('POST', '/game-topup/orders', token, {
          variant_id: game.packages[0]!.variant_id,
          player_uid: uid,
          idempotency_key: key,
        });
      expect((await order('123456789')).status).toBe(422); // ยังไม่เปิดขาย

      expect(
        (
          await call('PUT', '/admin/settings/game_topup', adminToken, {
            enabled: true,
            markup_percent: 5,
            review_after_minutes: 30,
          })
        ).status,
      ).toBeLessThan(300);
      const provider = (
        await call('GET', '/admin/game-topup/provider', adminToken)
      ).body!.data as {
        live: boolean;
        balance_baht: number;
        callback_url: string;
      };
      expect(provider).toMatchObject({ live: true, balance_baht: 1234.5 });
      expect(provider.callback_url).not.toContain(SECRET); // ไม่เปิดเผยรหัสลับ
      expect(
        (await call('GET', '/admin/game-topup/provider', token)).status,
      ).toBe(403);

      // UID ผิดรูปแบบของเกม → ไม่รับเงิน
      const bad = await order('abc');
      expect(bad.status).toBe(422);
      expect(bad.body?.error?.code).toBe('player_uid_invalid');
      expect(await balance()).toBe(5000);

      // ---- สั่งสำเร็จ: ตัดเงิน ส่งให้ wePAY ทันที ----
      const key = crypto.randomUUID();
      const ok = await order('123456789', key);
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      const okOrder = ok.body!.data as { order_id: string; status: string };
      expect(okOrder.status).toBe('processing');
      expect(await balance()).toBe(5000 - 1050);
      expect(paid).toHaveLength(1);
      expect(paid[0]).toMatchObject({
        type: 'gtopup',
        pay_to_company: 'ROV-M',
        pay_to_amount: '10',
        pay_to_ref1: '123456789',
      });
      expect(paid[0]!.dest_ref).toMatch(/^VZ[A-F0-9]{18}$/);
      expect(paid[0]!.resp_url).toContain(`key=${SECRET}`);
      // กดซ้ำด้วย key เดิม → คำสั่งซื้อเดิม ไม่ตัดเงิน/ส่งซ้ำ
      const again = await order('123456789', key);
      expect((again.body!.data as { order_id: string }).order_id).toBe(
        okOrder.order_id,
      );
      expect(await balance()).toBe(5000 - 1050);
      expect(paid).toHaveLength(1);

      // ---- webhook: รหัสลับผิด / ยังยืนยันกับ wePAY ไม่ได้ / สำเร็จ / ซ้ำ ----
      const body = {
        dest_ref: paid[0]!.dest_ref!,
        transaction_id: '5000',
        status: '2',
        sms: 'success',
      };
      expect((await callback('key=wrong', body)).status).toBe(403);
      expect((await callback(`key=${SECRET}`, body)).text).toBe(
        'ERROR|UNCONFIRMED',
      ); // wePAY ยังบอกว่ากำลังทำ
      txnStatus.get('5000')!.status = '2';
      expect((await callback(`key=${SECRET}`, body)).text).toMatch(/^SUCCEED/);
      expect((await callback(`key=${SECRET}`, body)).text).toMatch(
        /^SUCCEED\|ALREADY/,
      );
      const done = (
        await call('GET', `/game-topup/orders/${okOrder.order_id}`, token)
      ).body!.data as {
        order_status: string;
        items: { status: string; player_uid: string }[];
      };
      expect(done).toMatchObject({
        order_status: 'delivered',
        items: [{ status: 'succeeded', player_uid: '123456789' }],
      });
      const stranger = await browser().auth.signUp({
        email: 'gamer-stranger@test.local',
        password: 'stranger-pass-123',
      });
      expect(
        (
          await call(
            'GET',
            `/game-topup/orders/${okOrder.order_id}`,
            stranger.data.session!.access_token,
          )
        ).status,
      ).toBe(404);

      // ---- wePAY ปฏิเสธทันที (UID ไม่มีจริง) → คืนเงินอัตโนมัติ ----
      const rejected = await order('999999999');
      expect(rejected.status).toBe(201);
      const rejectedId = (rejected.body!.data as { order_id: string }).order_id;
      expect(await balance()).toBe(5000 - 1050);
      expect(
        (await call('GET', `/game-topup/orders/${rejectedId}`, token)).body!
          .data as {
          order_status: string;
          items: { status: string; refunded_satang: number }[];
        },
      ).toMatchObject({
        order_status: 'refunded',
        items: [{ status: 'refunded', refunded_satang: 1050 }],
      });

      // ---- wePAY รับแล้วแจ้งภายหลังว่าล้มเหลว → คืนเงินครั้งเดียว ----
      const later = await order('123456780');
      const laterId = (later.body!.data as { order_id: string }).order_id;
      expect(await balance()).toBe(5000 - 2100);
      const laterPay = paid.at(-1)!;
      txnStatus.get('5001')!.status = '4';
      const fail = {
        dest_ref: laterPay.dest_ref!,
        transaction_id: '5001',
        status: '4',
        sms: 'no',
      };
      expect((await callback(`key=${SECRET}`, fail)).text).toMatch(/^SUCCEED/);
      expect((await callback(`key=${SECRET}`, fail)).text).toMatch(
        /^SUCCEED\|ALREADY/,
      );
      expect(await balance()).toBe(5000 - 1050);
      expect(
        (
          (await call('GET', `/orders/${laterId}`, token)).body!.data as {
            status: string;
          }
        ).status,
      ).toBe('refunded');
      // ทุกครั้งที่ wePAY เรียกเข้ามาถูกบันทึกไว้ตรวจย้อนหลัง
      const { rows: logs } = await database.query<{ n: string }>(
        "select count(*) as n from public.provider_callbacks where provider = 'wepay'",
      );
      expect(Number(logs[0]!.n)).toBeGreaterThanOrEqual(5);

      // ---- เกมที่ต้องเลือกเซิร์ฟเวอร์ ----
      await call('POST', '/admin/game-topup/import', adminToken, {
        company_id: 'GENSHIN',
        category_id: categories[0]!.id,
        status: 'active',
      });
      const genshin = (await call('GET', '/game-topup/games/topup-genshin'))
        .body!.data as {
        servers: { value: string }[];
        packages: { variant_id: string }[];
      };
      expect(genshin.servers).toEqual([{ value: 'AS', name: 'Asia' }]);
      // นำเข้าซ้ำ: ลำดับและดาวแนะนำที่แอดมินตั้งต้องไม่หาย
      await database.query("update public.products set sort = 7, is_featured = true where slug = 'topup-genshin'");
      expect((await call('POST', '/admin/game-topup/import', adminToken, {
        company_id: 'GENSHIN', category_id: categories[0]!.id, status: 'active',
      })).status).toBeLessThan(300);
      expect((await database.query("select sort, is_featured from public.products where slug = 'topup-genshin'")).rows)
        .toEqual([{ sort: 7, is_featured: true }]);
      const g = (server?: string) =>
        call('POST', '/game-topup/orders', token, {
          variant_id: genshin.packages[0]!.variant_id,
          player_uid: '812345678',
          ...(server ? { player_server: server } : {}),
          idempotency_key: crypto.randomUUID(),
        });
      expect((await g()).status).toBe(400);
      expect((await g('EU')).status).toBe(400);
      expect((await g('AS')).status).toBe(201);
      expect(paid.at(-1)!.pay_to_ref1).toBe('812345678 AS');

      // ---- ระยะ 2: ยอด wePAY ไม่พอ → งานค้างตรวจ → แจ้งทีมงานในเว็บ + Telegram (ไม่ส่ง UID) ----
      await database.query(
        'update public.profiles set balance_satang = 5000 where id = $1',
        [signup.user!.id],
      );
      const stuck = await order('888880001');
      expect(stuck.status).toBe(201);
      const stuckId = (stuck.body!.data as { order_id: string }).order_id;
      const { rows: stuckJob } = await database.query<{
        id: string;
        status: string;
        order_no: string;
      }>(
        'select j.order_item_id as id, j.status, o.order_no from public.game_delivery_jobs j join public.order_items i on i.id = j.order_item_id join public.orders o on o.id = i.order_id where i.order_id = $1',
        [stuckId],
      );
      expect(stuckJob[0]!.status).toBe('review');
      const { rows: reviewNotes } = await database.query<{
        title: string;
        link: string;
      }>(
        "select title, link from public.notifications where type = 'game_review' and title like '%' || $1 and user_id = (select id from auth.users where email = 'admin@test.local')",
        [stuckJob[0]!.order_no],
      );
      expect(reviewNotes).toHaveLength(1);
      expect(reviewNotes[0]!.title).toBe(
        `เติมเกมรอตรวจ: ${stuckJob[0]!.order_no}`,
      );
      expect(reviewNotes[0]!.link).toBe('/admin/game-delivery');
      const { rows: tgReview } = await database.query<{ text: string }>(
        "select payload->>'text' as text from public.outbox where kind = 'telegram' and payload->>'event' = 'game_review'",
      );
      expect(tgReview).toHaveLength(1); // เปิด Telegram เฉพาะในเทสต์นี้
      expect(tgReview[0]!.text).toContain(
        `🎮 เติมเกมรอตรวจ ${stuckJob[0]!.order_no}`,
      );
      expect(tgReview[0]!.text).not.toContain('888880001');
      // ทีมงานคืนเงินเอง → ปิดงาน
      expect(
        (
          await call(
            'POST',
            `/admin/game-topup/jobs/${stuckJob[0]!.id}`,
            adminToken,
            {
              action: 'refund',
              note: 'ทดสอบคืนเงิน',
            },
          )
        ).status,
      ).toBeLessThan(300);

      // ---- ระยะ 2: รายงานกำไรรายวัน (นับเฉพาะที่เกิดในเทสต์นี้ = ส่วนต่างจากก่อนเริ่ม) ----
      expect(
        (await call('GET', '/admin/game-topup/report', token)).status,
      ).toBe(403);
      const after = await report();
      expect(after.days).toBe(7);
      const diff = (k: keyof ReportSums) => after.totals[k] - before.totals[k];
      expect(diff('succeeded')).toBe(1); // ROV 10 บาท สำเร็จ 1 รายการ
      expect(diff('refunded')).toBe(3); // ปฏิเสธทันที + ล้มเหลวภายหลัง + ทีมงานคืนเงิน
      expect(diff('pending')).toBe(1); // Genshin ยังรอผล
      expect(diff('revenue_satang')).toBe(1050);
      expect(diff('refunded_satang')).toBe(3150);
      expect(diff('cost_satang')).toBeGreaterThan(0);
      expect(diff('profit_satang')).toBe(1050 - diff('cost_satang'));
      expect(
        after.by_kind.game!.succeeded - before.by_kind.game!.succeeded,
      ).toBe(1);

      // ---- ระยะ 2: ยอด wePAY ต่ำกว่าที่ตั้ง → แจ้งวันละครั้ง ----
      const { runWepayBalance } =
        await import('../../modules/game-topup/wepay-balance');
      expect(await runWepayBalance()).toMatchObject({
        checked: true,
        balance: 1234.5,
        alerted: false,
      }); // ค่าเริ่มต้น 500
      await call('PUT', '/admin/settings/game_topup', adminToken, {
        enabled: true,
        markup_percent: 5,
        review_after_minutes: 30,
        low_balance_baht: 2000,
      });
      expect(await runWepayBalance()).toMatchObject({
        checked: true,
        balance: 1234.5,
        alerted: true,
      });
      expect(await runWepayBalance()).toMatchObject({ alerted: false }); // ไม่ซ้ำใน 24 ชม.
      const { rows: lowNotes } = await database.query<{ title: string }>(
        "select title from public.notifications where type = 'wepay_balance' and user_id = (select id from auth.users where email = 'admin@test.local')",
      );
      expect(lowNotes.map((n) => n.title)).toEqual([
        'ยอดเงิน wePAY เหลือ ฿1,234.50',
      ]);
      const { rows: tgLow } = await database.query<{ n: string }>(
        "select count(*) as n from public.outbox where kind = 'telegram' and payload->>'event' = 'wepay_balance'",
      );
      expect(Number(tgLow[0]!.n)).toBe(1);
      await call('PUT', '/admin/settings/game_topup', adminToken, {
        enabled: true,
        markup_percent: 5,
        review_after_minutes: 30,
        low_balance_baht: 0,
      });
      expect(await runWepayBalance()).toEqual({
        checked: false,
        reason: 'off',
      });
      expect(
        (
          (await call('GET', '/game-topup/games')).body!.data as {
            items: unknown[];
          }
        ).items,
      ).toHaveLength(2);
    } finally {
      globalThis.fetch = realFetch;
      for (const k of [
        'WEPAY_USERNAME',
        'WEPAY_PASSWORD',
        'WEPAY_CALLBACK_SECRET',
        'WEPAY_API_URL',
      ])
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      await call('PUT', '/admin/settings/game_topup', adminToken, {
        enabled: false,
        markup_percent: 5,
        review_after_minutes: 30,
      });
      const database = await localDb();
      await database.exec(
        "update public.products set status = 'archived' where slug in ('topup-rov-m', 'topup-genshin')",
      );
      // คืนค่า Telegram + ล้างคิวแจ้งเตือนที่เทสต์นี้สร้าง
      await database.exec(
        `update public.store_settings set value = value || '{"enabled": false, "chat_id": ""}'::jsonb where key = 'telegram';
         delete from public.outbox where kind = 'telegram';`,
      );
    }
  });

  it('wePAY mobile + cards: profit rules, price sync from wePAY, phone check, card code encrypted', async () => {
    // ---- wePAY จำลอง: มือถือ TRMV 35 ยอด (เกิน 30) + บัตร TMN · ส่วนลดตอบผ่าน payee_info ----
    const { clearWepayCatalogCache } =
      await import('../../modules/game-topup/wepay.client');
    const { handleWepayCallback } =
      await import('../../modules/game-topup/wepay.callback');
    const SECRET = 'test-callback-secret-1234567890';
    const saved = { ...process.env };
    Object.assign(process.env, {
      WEPAY_USERNAME: 'shop',
      WEPAY_PASSWORD: 'pw',
      WEPAY_CALLBACK_SECRET: SECRET,
      WEPAY_API_URL: 'https://wepay.test',
    });
    clearWepayCatalogCache();
    const discounts: Record<string, number> = { TRMV: 3, TMN: 2 };
    const paid: Record<string, string>[] = [];
    const txns = new Map<
      string,
      { dest: string; status: string; sms: string }
    >();
    let nextTxn = 7000;
    const catalog = {
      data: {
        gtopup: [],
        mtopup: [
          {
            company_id: 'TRMV',
            company_name: 'TrueMove H',
            minimum_amount: 10,
            maximum_amount: 1000,
            denomination: Array.from({ length: 35 }, (_, i) => ({
              price: (i + 1) * 10,
              description: `เติม ${(i + 1) * 10} บาท`,
            })),
          },
        ],
        cashcard: [
          {
            company_id: 'TMN',
            company_name: 'TrueMoney',
            denomination: [
              { price: 50, description: 'บัตร 50 บาท' },
              { price: 100, description: 'บัตร 100 บาท' },
            ],
          },
        ],
      },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://wepay.test')) return realFetch(input, init);
      if (url.includes('comp_export')) return Response.json(catalog);
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (form.get('payee_info') === 'true')
        return Response.json({
          code: '00000',
          discount: discounts[form.get('pay_to_company') ?? ''] ?? 0,
        });
      if (form.get('type') === 'balance_inquiry')
        return Response.json({ code: '00000', available_balance: 500 });
      if (form.get('type') === 'get_output') {
        const t = txns.get(form.get('transaction_id') ?? '');
        if (!t || t.status === '0') return Response.json({ code: '30004' });
        return Response.json({
          code: '00000',
          output: `dest_ref=${t.dest}&transaction_id=${form.get('transaction_id')}&sms=${encodeURIComponent(t.sms)}&status=${t.status}`,
        });
      }
      paid.push(Object.fromEntries(form.entries()));
      const txn = String(nextTxn++);
      txns.set(txn, { dest: form.get('dest_ref')!, status: '0', sms: '' });
      const amount = Number(form.get('pay_to_amount'));
      const off = discounts[form.get('pay_to_company') ?? ''] ?? 0;
      return Response.json({
        code: '00000',
        transaction_id: Number(txn),
        total_amount: (amount * (100 - off)) / 100,
        balance: 100,
      });
    }) as typeof fetch;
    const callback = (body: Record<string, string>) =>
      handleWepayCallback(
        new Request(`http://localhost:3001/api/webhooks/wepay?key=${SECRET}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(body).toString(),
        }),
      ).then((r) => r.text());
    const database = await localDb();
    type Pkg = { variant_id: string; name: string; price_satang: number };
    const detail = async (slug: string) =>
      (await call('GET', `/game-topup/games/${slug}`)).body!.data as {
        type: string;
        input: string;
        packages: Pkg[];
      };

    try {
      const stranger = (
        await browser().auth.signUp({
          email: 'mobile-stranger@test.local',
          password: 'stranger-pass-123',
        })
      ).data.session!.access_token;
      const categories = (await call('GET', '/categories')).body!.data as {
        id: string;
      }[];
      // ---- หลังบ้าน: รายชื่อค่ายมือถือ → เกิน 30 ยอด ต้องให้เลือกยอด ----
      const mobileCat = (
        await call('GET', '/admin/game-topup/catalog?type=mtopup', adminToken)
      ).body!.data as {
        company_id: string;
        packages: number;
        amounts?: unknown[];
        example_100: { sale_satang: number };
      }[];
      expect(mobileCat).toHaveLength(1);
      expect(mobileCat[0]).toMatchObject({ company_id: 'TRMV', packages: 35 });
      expect(mobileCat[0]!.amounts).toHaveLength(35);
      expect(mobileCat[0]!.example_100.sale_satang).toBe(10200); // ค่าเริ่มต้นมือถือ = ราคาหน้าบัตร + 2 บาท

      const mobile = await call(
        'POST',
        '/admin/game-topup/import',
        adminToken,
        {
          type: 'mtopup',
          company_id: 'TRMV',
          category_id: categories[0]!.id,
          status: 'active',
        },
      );
      expect(mobile.status, JSON.stringify(mobile.body)).toBe(200);
      // ไม่เลือกยอด = นำเข้าครบทุกยอดที่ wePAY ส่งมา (เลิกจำกัด 30 ยอด)
      expect(mobile.body!.data).toMatchObject({
        slug: 'topup-mobile-trmv',
        packages: 35,
        skipped: 0,
      });
      const card = await call('POST', '/admin/game-topup/import', adminToken, {
        type: 'cashcard',
        company_id: 'TMN',
        category_id: categories[0]!.id,
        status: 'active',
      });
      expect(card.status, JSON.stringify(card.body)).toBe(200);
      expect(card.body!.data).toMatchObject({ slug: 'card-tmn', packages: 2 });

      // หน้าร้านแยกตามชนิด: ?type=mobile / card · เกมไม่ปนกัน
      const listOf = async (type: string) =>
        (
          (await call('GET', `/game-topup/games?type=${type}`)).body!.data as {
            items: { slug: string }[];
          }
        ).items.map((i) => i.slug);
      expect(await listOf('mobile')).toEqual(['topup-mobile-trmv']);
      expect(await listOf('card')).toEqual(['card-tmn']);
      expect(await listOf('game')).not.toContain('card-tmn');

      const trmv = await detail('topup-mobile-trmv');
      expect(trmv).toMatchObject({ type: 'mtopup', input: 'phone' });
      expect(trmv.packages[0]).toMatchObject({ price_satang: 1200 });
      expect((await detail('card-tmn')).input).toBe('none');

      // ---- ซิงก์ราคา: เรียนส่วนลดจาก wePAY → ทุนจริงลดลง ราคาขายคงที่ (คิดจากหน้าบัตร) ----
      const sync = await call('POST', '/admin/game-topup/sync', adminToken);
      expect(sync.status, JSON.stringify(sync.body)).toBe(200);
      expect(
        (sync.body!.data as { rates_checked: number }).rates_checked,
      ).toBeGreaterThanOrEqual(2);
      const cost = async (code: string) =>
        (
          await database.query<{ sale: number; cost: number }>(
            'select sale_price_satang as sale, cost_price_satang as cost from public.product_variants where code = $1',
            [code],
          )
        ).rows[0]!;
      expect(await cost('wpm_trmv_1000')).toEqual({ sale: 1200, cost: 970 });
      expect(await cost('wpc_tmn_5000')).toEqual({ sale: 5000, cost: 4900 });
      expect(
        (await call('POST', '/admin/game-topup/sync', stranger)).status,
      ).toBe(403);

      // ---- กฎกำไร: มือถือทั้งประเภท = ทุน + 2% → ราคาเปลี่ยนทันที + มีประวัติ ----
      const rule = await call('PUT', '/admin/game-topup/pricing', adminToken, {
        type: 'mtopup',
        company_id: '*',
        mode: 'cost_plus',
        markup_percent: 2,
      });
      expect(rule.status, JSON.stringify(rule.body)).toBe(200);
      expect(await cost('wpm_trmv_1000')).toEqual({ sale: 990, cost: 970 }); // 9.70 × 1.02 = 9.894 → 9.90
      const pricing = (
        await call('GET', '/admin/game-topup/pricing', adminToken)
      ).body!.data as { defaults: { type: string; rule: { mode: string } }[] };
      expect(pricing.defaults.find((d) => d.type === 'mtopup')!.rule.mode).toBe(
        'cost_plus',
      );
      const logs = (await call('GET', '/admin/game-topup/sync-log', adminToken))
        .body!.data as { variant_code: string; new_price_satang: number }[];
      expect(logs).toContainEqual(
        expect.objectContaining({
          variant_code: 'wpm_trmv_1000',
          new_price_satang: 990,
        }),
      );

      // แอดมินกรอกส่วนลดเอง (สำรอง) → ซิงก์ไม่ทับ
      await call('PUT', '/admin/game-topup/rates', adminToken, {
        type: 'cashcard',
        company_id: 'TMN',
        discount_percent: 5,
      });
      expect(await cost('wpc_tmn_5000')).toEqual({ sale: 5000, cost: 4750 });
      await call('POST', '/admin/game-topup/sync', adminToken);
      expect(await cost('wpc_tmn_5000')).toEqual({ sale: 5000, cost: 4750 });

      // ---- wePAY ปิดแพ็กเกจ → ซิงก์ปิดตาม · เปิดกลับ → เปิดคืน ----
      catalog.data.cashcard[0]!.denomination[1] = {
        price: 100,
        description: 'บัตร 100 บาท',
        product_availability: false,
      } as never;
      await call('POST', '/admin/game-topup/sync', adminToken);
      expect((await detail('card-tmn')).packages).toHaveLength(1);
      catalog.data.cashcard[0]!.denomination[1] = {
        price: 100,
        description: 'บัตร 100 บาท',
      };
      await call('POST', '/admin/game-topup/sync', adminToken);
      expect((await detail('card-tmn')).packages).toHaveLength(2);

      // ---- ลูกค้าสั่ง ----
      await call('PUT', '/admin/settings/game_topup', adminToken, {
        enabled: true,
        markup_percent: 5,
        review_after_minutes: 30,
      });
      const { data: signup } = await browser().auth.signUp({
        email: 'mobile-buyer@test.local',
        password: 'mobile-pass-123',
      });
      const token = signup.session!.access_token;
      await database.query(
        'update public.profiles set balance_satang = 20000 where id = $1',
        [signup.user!.id],
      );
      const balance = async () =>
        Number(
          (
            await database.query<{ b: string }>(
              'select balance_satang as b from public.profiles where id = $1',
              [signup.user!.id],
            )
          ).rows[0]!.b,
        );
      const buy = (variant: string, uid?: string) =>
        call('POST', '/game-topup/orders', token, {
          variant_id: variant,
          ...(uid !== undefined ? { player_uid: uid } : {}),
          idempotency_key: crypto.randomUUID(),
        });
      const tenBaht = (await detail('topup-mobile-trmv')).packages[0]!;

      // เบอร์ผิด → 422 ไม่ตัดเงิน
      const bad = await buy(tenBaht.variant_id, '12345');
      expect(bad.status).toBe(422);
      expect(bad.body?.error?.code).toBe('phone_invalid');
      expect(await balance()).toBe(20000);

      // เบอร์มีขีด → ส่งให้ wePAY เป็นตัวเลขล้วน · ทุนจริงจาก total_amount
      const ok = await buy(tenBaht.variant_id, '081-234-5678');
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(await balance()).toBe(20000 - 990);
      expect(paid.at(-1)).toMatchObject({
        type: 'mtopup',
        pay_to_company: 'TRMV',
        pay_to_amount: '10',
        pay_to_ref1: '0812345678',
      });

      // ---- VIP: มือถือและบัตร (กำไรบาง) จ่ายเต็ม ไม่ลด VIP ----
      await database.query(
        `insert into public.user_memberships (user_id, plan_id, expires_at)
         select $1, id, now() + interval '30 days' from public.membership_plans
          where discount_percent > 0 order by discount_percent desc limit 1`,
        [signup.user!.id],
      );
      const beforeVip = await balance();
      expect((await buy(tenBaht.variant_id, '0812345678')).status).toBe(201);
      expect(await balance()).toBe(beforeVip - 990);
      const vipCard = (await detail('card-tmn')).packages[0]!;
      const afterMobile = await balance();
      expect((await buy(vipCard.variant_id)).status).toBe(201);
      expect(afterMobile - (await balance())).toBe(vipCard.price_satang);

      // ---- คูปองไม่ลดสินค้า wePAY: มีแต่ของ wePAY = ใช้ไม่ได้ ไม่ตัดเงิน · ตะกร้าปน = ลดเฉพาะส่วนอื่น (หลังหัก VIP) ----
      await database.query(
        "insert into public.coupons (code, discount_percent, max_uses_per_user) values ('WEPAY10', 10, 99)",
      );
      const beforeCoupon = await balance();
      for (const [variant, uid] of [
        [tenBaht.variant_id, '0812345678'],
        [vipCard.variant_id, undefined],
      ] as const) {
        const refused = await call('POST', '/game-topup/orders', token, {
          variant_id: variant,
          ...(uid ? { player_uid: uid } : {}),
          coupon_code: 'WEPAY10',
          idempotency_key: crypto.randomUUID(),
        });
        expect(refused.status, JSON.stringify(refused.body)).toBe(422);
        expect(refused.body?.error?.code).toBe('coupon_not_applicable');
      }
      expect(await balance()).toBe(beforeCoupon);
      const other = (
        await database.query<{ id: string; price: number; vip: number }>(
          `select v.id, public.store_unit_price(v.id)::int as price, public.current_vip_discount($1) as vip
             from public.product_variants v join public.products p on p.id = v.product_id
            where v.active and p.status = 'active' and p.kind::text = 'app' and not p.requires_uid
              and v.delivery_mode not in ('provider', 'inventory') and v.stock_counter is null
              and public.store_unit_price(v.id) >= 5000 limit 1`,
          [signup.user!.id],
        )
      ).rows[0]!;
      const mixed = (
        await database.query<{ id: string }>(
          "select public.place_order($1, 'mix@test.local', $2::jsonb, 'wallet', 'WEPAY10') as id",
          [
            signup.user!.id,
            JSON.stringify([
              { variant_id: other.id, quantity: 1 },
              { variant_id: vipCard.variant_id, quantity: 1, player_uid: 'CARD', provider_live: true },
            ]),
          ],
        )
      ).rows[0]!;
      const mixedOrder = (
        await database.query<{ discount: number; amount: number }>(
          'select discount_satang::int as discount, amount_satang::int as amount from public.orders where id = $1',
          [mixed.id],
        )
      ).rows[0]!;
      const vipOff = Math.floor((other.price * other.vip) / 100);
      const couponOff = Math.floor((other.price - vipOff) / 10);
      expect(mixedOrder.discount).toBe(vipOff + couponOff);
      expect(mixedOrder.amount).toBe(
        other.price + vipCard.price_satang - vipOff - couponOff,
      );
      await database.query("select public.release_order_stock($1, 'cancelled')", [mixed.id]);
      await database.query(
        'delete from public.user_memberships where user_id = $1',
        [signup.user!.id],
      );
      await database.query(
        'update public.profiles set balance_satang = $2 where id = $1',
        [signup.user!.id, beforeVip],
      );

      // ---- ราคาตัวแทน = ทุน 9.70 + 0.10 · ลูกค้าปลีกยังเห็นและจ่าย 9.90 ----
      const agentRule = (baht: number | null) =>
        call('PUT', '/admin/game-topup/pricing', adminToken, {
          type: 'mtopup',
          company_id: '*',
          mode: 'cost_plus',
          markup_percent: 2,
          agent_markup_baht: baht,
        });
      const seenPrice = async (as?: string) =>
        (
          (await call('GET', '/game-topup/games/topup-mobile-trmv', as)).body!
            .data as { packages: { price_satang: number }[] }
        ).packages[0]!.price_satang;
      const agentSaved = await agentRule(0.1);
      expect(agentSaved.status, JSON.stringify(agentSaved.body)).toBe(200);
      expect(await seenPrice(token)).toBe(990);
      await database.query(
        "insert into public.user_roles (user_id, role_code) values ($1, 'reseller')",
        [signup.user!.id],
      );
      expect(await seenPrice(token)).toBe(980);
      // ตัวแทนสมัคร VIP ไม่ได้ (เฉพาะลูกค้าปลีก)
      const agentVip = await call('POST', '/memberships', token, {
        plan_code: 'vip_monthly',
        payment_method: 'promptpay',
      });
      expect(agentVip.status).toBe(422);
      expect(agentVip.body?.error?.code).toBe('retail_only');
      expect(await seenPrice()).toBe(990); // คนทั่วไปไม่เห็นราคาตัวแทน
      const beforeAgent = await balance();
      const agentOrder = await buy(tenBaht.variant_id, '0812345678');
      expect(agentOrder.status, JSON.stringify(agentOrder.body)).toBe(201);
      expect(await balance()).toBe(beforeAgent - 980);
      // ล้างกฎตัวแทน → ตัวแทนกลับไปจ่ายราคาปลีก
      await agentRule(null);
      expect(await seenPrice(token)).toBe(990);
      await database.query(
        "delete from public.user_roles where user_id = $1 and role_code = 'reseller'",
        [signup.user!.id],
      );
      await database.query(
        'update public.profiles set balance_satang = $2 where id = $1',
        [signup.user!.id, beforeAgent],
      );

      // บัตร: ไม่ต้องกรอกอะไร · ref1 = 0000000000
      const fifty = (await detail('card-tmn')).packages[0]!;
      const cardOrder = await buy(fifty.variant_id);
      expect(cardOrder.status, JSON.stringify(cardOrder.body)).toBe(201);
      const cardOrderId = (cardOrder.body!.data as { order_id: string })
        .order_id;
      const cardPay = paid.at(-1)!;
      expect(cardPay).toMatchObject({
        type: 'cashcard',
        pay_to_company: 'TMN',
        pay_to_ref1: '0000000000',
      });

      // wePAY แจ้งสำเร็จพร้อมรหัสบัตร → เก็บแบบเข้ารหัส ไม่มีรหัสในบันทึกใดๆ
      const PIN = 'PIN 1234-5678-9012';
      const txn = [...txns.entries()].find(
        ([, t]) => t.dest === cardPay.dest_ref,
      )!;
      txn[1].status = '2';
      txn[1].sms = PIN;
      expect(
        await callback({
          dest_ref: cardPay.dest_ref!,
          transaction_id: txn[0],
          status: '2',
          sms: PIN,
        }),
      ).toMatch(/^SUCCEED/);
      const { rows: items } = await database.query<{
        id: string;
        provider_note: string | null;
      }>(
        `select oi.id, j.provider_note from public.order_items oi
           join public.game_delivery_jobs j on j.order_item_id = oi.id
          where oi.order_id = $1`,
        [cardOrderId],
      );
      const itemId = items[0]!.id;
      expect(items[0]!.provider_note ?? '').not.toContain('1234');
      const { rows: leaks } = await database.query<{ n: string }>(
        `select count(*) as n from public.provider_callbacks where payload::text like '%1234-5678%'`,
      );
      expect(Number(leaks[0]!.n)).toBe(0);
      const { rows: inv } = await database.query<{ c: string }>(
        `select secret_ciphertext as c from public.inventory where delivered_order_item_id = $1`,
        [itemId],
      );
      expect(inv).toHaveLength(1);
      expect(inv[0]!.c).not.toContain('1234');

      // เจ้าของดูรหัสได้ · คนอื่น 404
      const reveal = await call(
        'GET',
        `/order-items/${itemId}/delivery`,
        token,
      );
      expect(reveal.status, JSON.stringify(reveal.body)).toBe(200);
      expect((reveal.body!.data as { secrets: string[] }).secrets).toEqual([
        PIN,
      ]);
      expect(
        (await call('GET', `/order-items/${itemId}/delivery`, stranger)).status,
      ).toBe(404);
    } finally {
      globalThis.fetch = realFetch;
      for (const k of [
        'WEPAY_USERNAME',
        'WEPAY_PASSWORD',
        'WEPAY_CALLBACK_SECRET',
        'WEPAY_API_URL',
      ])
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      clearWepayCatalogCache();
      await call('PUT', '/admin/settings/game_topup', adminToken, {
        enabled: false,
        markup_percent: 5,
        review_after_minutes: 30,
      });
      await database.exec(
        "update public.products set status = 'archived' where slug in ('topup-mobile-trmv', 'card-tmn')",
      );
    }
  });

  it('wePAY bill payment: allowlist only, fee pricing, bill amount + refs checked, full refund on failure', async () => {
    // ---- wePAY จำลอง: บิล MEA (เปิด) · KBANKC บัตรเครดิต (ไม่เปิด) · MWA บังคับบาร์โค้ด (ไม่เปิด) ----
    const { clearWepayCatalogCache } =
      await import('../../modules/game-topup/wepay.client');
    const { handleWepayCallback } =
      await import('../../modules/game-topup/wepay.callback');
    const SECRET = 'test-callback-secret-1234567890';
    const saved = { ...process.env };
    Object.assign(process.env, {
      WEPAY_USERNAME: 'shop',
      WEPAY_PASSWORD: 'pw',
      WEPAY_CALLBACK_SECRET: SECRET,
      WEPAY_API_URL: 'https://wepay.test',
    });
    clearWepayCatalogCache();
    const bill = (id: string, name: string, extra: object = {}) => ({
      company_id: id,
      company_name: name,
      fee: 6,
      minimum_amount: 10,
      maximum_amount: 30000,
      barcode_only: false,
      refs: [
        { key: 'ref1', name: 'บัญชีแสดงสัญญาเลขที่ (9 หลัก)' },
        { key: 'ref2', name: 'เลขที่บนใบแจ้งหนี้ (11 หลัก)' },
        { key: 'ref3', name: null },
      ],
      additional_info: '- ตัดชำระภายใน <b>1 วัน</b>',
      ...extra,
    });
    const catalog = {
      data: {
        gtopup: [],
        mtopup: [],
        cashcard: [],
        billpay: [
          bill('MEA', 'การไฟฟ้านครหลวง'),
          bill('KBANKC', 'บัตรเครดิตกสิกรไทย'),
          bill('MWA', 'การประปานครหลวง', { barcode_only: true }),
        ],
      },
    };
    const paid: Record<string, string>[] = [];
    const txns = new Map<string, { dest: string; status: string }>();
    let nextTxn = 9000;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://wepay.test')) return realFetch(input, init);
      if (url.includes('comp_export')) return Response.json(catalog);
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (form.get('type') === 'balance_inquiry')
        return Response.json({ code: '00000', available_balance: 5000 });
      if (form.get('type') === 'get_output') {
        const t = txns.get(form.get('transaction_id') ?? '');
        if (!t || t.status === '0') return Response.json({ code: '30004' });
        return Response.json({
          code: '00000',
          output: `dest_ref=${t.dest}&transaction_id=${form.get('transaction_id')}&sms=&status=${t.status}`,
        });
      }
      paid.push(Object.fromEntries(form.entries()));
      const txn = String(nextTxn++);
      txns.set(txn, { dest: form.get('dest_ref')!, status: '0' });
      return Response.json({
        code: '00000',
        transaction_id: Number(txn),
        total_amount: Number(form.get('pay_to_amount')) + 6,
      });
    }) as typeof fetch;
    const database = await localDb();

    try {
      const categories = (await call('GET', '/categories')).body!.data as {
        id: string;
      }[];
      // ---- หลังบ้าน: เห็นเฉพาะบิลที่อนุญาตและไม่บังคับบาร์โค้ด ----
      const cat = (
        await call('GET', '/admin/game-topup/catalog?type=billpay', adminToken)
      ).body!.data as {
        company_id: string;
        example_100: { sale_satang: number; cost_satang: number };
      }[];
      expect(cat.map((c) => c.company_id)).toEqual(['MEA']);
      // ค่าเริ่มต้น: ค่าธรรมเนียม wePAY 6 + ค่าบริการร้าน 10 บาท
      expect(cat[0]!.example_100).toMatchObject({ sale_satang: 1600, cost_satang: 600 });
      expect(
        (
          await call('POST', '/admin/game-topup/import', adminToken, {
            type: 'billpay',
            company_id: 'KBANKC',
            category_id: categories[0]!.id,
          })
        ).status,
      ).toBe(404);

      const imp = await call('POST', '/admin/game-topup/import', adminToken, {
        type: 'billpay',
        company_id: 'MEA',
        category_id: categories[0]!.id,
        status: 'active',
      });
      expect(imp.status, JSON.stringify(imp.body)).toBe(200);
      expect(imp.body!.data).toMatchObject({ slug: 'bill-mea', packages: 1 });

      // หน้าร้าน /bills: ช่องกรอกตามบิล + ช่วงยอด
      const list = (await call('GET', '/game-topup/games?type=bill')).body!
        .data as { items: { slug: string }[] };
      expect(list.items.map((i) => i.slug)).toEqual(['bill-mea']);
      const detail = (await call('GET', '/game-topup/games/bill-mea')).body!
        .data as {
        input: string;
        bill: { refs: { key: string }[]; min: number; max: number; info: string };
        packages: { variant_id: string; price_satang: number }[];
      };
      expect(detail.input).toBe('bill');
      expect(detail.bill.refs.map((r) => r.key)).toEqual(['ref1', 'ref2']);
      expect(detail.bill).toMatchObject({ min: 10, max: 30000, info: '- ตัดชำระภายใน 1 วัน' });
      expect(detail.packages).toHaveLength(1);
      expect(detail.packages[0]!.price_satang).toBe(1600);
      const variant = detail.packages[0]!.variant_id;

      // ---- ลูกค้าจ่ายบิล ----
      await call('PUT', '/admin/settings/game_topup', adminToken, {
        enabled: true,
        markup_percent: 5,
        review_after_minutes: 30,
      });
      const { data: signup } = await browser().auth.signUp({
        email: 'bill-buyer@test.local',
        password: 'bill-pass-123',
      });
      const token = signup.session!.access_token;
      await database.query(
        'update public.profiles set balance_satang = 100000 where id = $1',
        [signup.user!.id],
      );
      const balance = async () =>
        Number(
          (
            await database.query<{ b: string }>(
              'select balance_satang as b from public.profiles where id = $1',
              [signup.user!.id],
            )
          ).rows[0]!.b,
        );
      const pay = (body: Record<string, unknown>) =>
        call('POST', '/game-topup/orders', token, {
          variant_id: variant,
          idempotency_key: crypto.randomUUID(),
          ...body,
        });

      // ขาดเลขอ้างอิงที่ 2 / ยอดต่ำกว่าขั้นต่ำ / อักขระแปลก → 422 ไม่ตัดเงิน
      const noRef2 = await pay({ bill_amount: 500, bill_ref1: '012345678' });
      expect(noRef2.status).toBe(422);
      expect(noRef2.body?.error?.code).toBe('bill_ref_required');
      const tooLow = await pay({
        bill_amount: 5,
        bill_ref1: '012345678',
        bill_ref2: '12345678901',
      });
      expect(tooLow.body?.error?.code).toBe('bill_amount_invalid');
      const weird = await pay({
        bill_amount: 500,
        bill_ref1: '0123<script>',
        bill_ref2: '12345678901',
      });
      expect(weird.body?.error?.code).toBe('bill_ref_invalid');
      expect(await balance()).toBe(100000);

      // ฐานข้อมูลกันอีกชั้น: เรียก place_order ตรงด้วยยอดเกินช่วง → ปฏิเสธ
      await expect(
        database.query(
          `select public.place_order($1, 'bill-buyer@test.local', $2::jsonb, 'wallet')`,
          [
            signup.user!.id,
            JSON.stringify([
              {
                variant_id: variant,
                player_uid: '012345678',
                provider_live: 'true',
                bill_amount_satang: 5_000_000,
              },
            ]),
          ],
        ),
      ).rejects.toThrow(/bill_amount_invalid/);

      // ---- คูปอง + VIP กับการจ่ายบิล: ไม่ลดทั้งยอดบิลและค่าบริการ (20270121000000_coupon_skip_wepay.sql) ----
      await database.query(
        `insert into public.user_memberships (user_id, plan_id, expires_at)
         select $1, id, now() + interval '30 days' from public.membership_plans
          where discount_percent > 0 order by discount_percent desc limit 1`,
        [signup.user!.id],
      );
      await database.query(
        `insert into public.coupons (code, discount_percent, discount_satang, min_spend_satang) values
          ('BILL10', 10, null, 0), ('BILLFLAT', null, 500, 0), ('BILLMIN', 10, null, 60000)`,
      );
      // บิลอย่างเดียว + คูปอง → 422 ไม่ตัดเงิน ไม่มีออเดอร์ ไม่ส่งไป wePAY
      const sentBefore = paid.length;
      for (const coupon_code of ['BILL10', 'BILLFLAT']) {
        const refused = await pay({
          bill_amount: 500,
          bill_ref1: '012345678',
          bill_ref2: '12345678901',
          coupon_code,
        });
        expect(refused.status, JSON.stringify(refused.body)).toBe(422);
        expect(refused.body?.error?.code).toBe('coupon_not_applicable');
      }
      expect(await balance()).toBe(100000);
      expect(paid.length).toBe(sentBefore);
      const { rows: noOrder } = await database.query(
        'select id from public.orders where user_id = $1',
        [signup.user!.id],
      );
      expect(noOrder).toHaveLength(0);

      // สั่งตรงที่ฐานข้อมูล แล้วยกเลิกคืนสต๊อก → คืนยอดของออเดอร์
      const app = (
        await database.query<{ id: string; price: number; vip: number }>(
          `select v.id, public.store_unit_price(v.id)::int as price, public.current_vip_discount($1) as vip
             from public.product_variants v join public.products p on p.id = v.product_id
            where v.active and p.status = 'active' and p.kind::text = 'app' and not p.requires_uid
              and v.delivery_mode not in ('provider', 'inventory') and v.stock_counter is null
              and public.store_unit_price(v.id) between 5000 and 59999 limit 1`,
          [signup.user!.id],
        )
      ).rows[0]!;
      const billLine = {
        variant_id: variant,
        player_uid: '012345678',
        provider_live: 'true',
        bill_amount_satang: 50000,
      };
      const place = async (items: object[], coupon: string | null) => {
        const id = (
          await database.query<{ id: string }>(
            "select public.place_order($1, 'bill-buyer@test.local', $2::jsonb, 'wallet', $3) as id",
            [signup.user!.id, JSON.stringify(items), coupon],
          )
        ).rows[0]!.id;
        const row = (
          await database.query<{ subtotal: number; discount: number; amount: number }>(
            `select subtotal_satang::int as subtotal, discount_satang::int as discount,
                    amount_satang::int as amount from public.orders where id = $1`,
            [id],
          )
        ).rows[0]!;
        await database.query("select public.release_order_stock($1, 'cancelled')", [id]);
        return row;
      };
      // VIP จ่ายบิลเต็ม
      expect(await place([billLine], null)).toEqual({ subtotal: 51600, discount: 0, amount: 51600 });
      // ตะกร้าปน: ลด VIP + คูปองเฉพาะแอป · บิล 500 + ค่าบริการ 16 จ่ายเต็ม
      const vipOff = Math.floor((app.price * app.vip) / 100);
      expect(app.vip).toBeGreaterThan(0);
      for (const [coupon, off] of [
        ['BILL10', Math.floor((app.price - vipOff) / 10)],
        ['BILLFLAT', 500],
      ] as const)
        expect(await place([{ variant_id: app.id, quantity: 1 }, billLine], coupon)).toEqual({
          subtotal: app.price + 51600,
          discount: vipOff + off,
          amount: app.price - vipOff - off + 51600,
        });
      // ยอดบิลไม่ช่วยให้ถึงขั้นต่ำของคูปอง
      await expect(
        place([{ variant_id: app.id, quantity: 1 }, { ...billLine, bill_amount_satang: 100000 }], 'BILLMIN'),
      ).rejects.toThrow(/coupon_min_spend/);
      await database.query('delete from public.user_memberships where user_id = $1', [signup.user!.id]);

      // สำเร็จ: ตัด ยอดบิล + ค่าบริการ · ส่ง ref2 ให้ wePAY · ไม่ส่ง ref3
      const ok = await pay({
        bill_amount: 734.5,
        bill_ref1: '012345678',
        bill_ref2: '12345678901',
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(await balance()).toBe(100000 - 73450 - 1600);
      const sent = paid.at(-1)!;
      expect(sent).toMatchObject({
        type: 'billpay',
        pay_to_company: 'MEA',
        pay_to_amount: '734.50',
        pay_to_ref1: '012345678',
        pay_to_ref2: '12345678901',
      });
      expect(sent.pay_to_ref3).toBeUndefined();
      const orderId = (ok.body!.data as { order_id: string }).order_id;
      const status = (await call('GET', `/game-topup/orders/${orderId}`, token))
        .body!.data as { items: { bill_amount_satang: number | null }[] };
      expect(status.items[0]!.bill_amount_satang).toBe(73450);
      const { rows: cost } = await database.query<{ c: string }>(
        'select unit_cost_satang as c from public.order_items where order_id = $1',
        [orderId],
      );
      expect(Number(cost[0]!.c)).toBe(74050); // ทุนจริงจาก total_amount = ยอดบิล + 6

      // wePAY แจ้งล้มเหลว → คืนเงินเต็ม (ยอดบิล + ค่าบริการ) ครั้งเดียว
      const txn = [...txns.entries()].find(([, t]) => t.dest === sent.dest_ref)!;
      txn[1].status = '4';
      const res = await handleWepayCallback(
        new Request(`http://localhost:3001/api/webhooks/wepay?key=${SECRET}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            dest_ref: sent.dest_ref!,
            transaction_id: txn[0],
            status: '4',
          }).toString(),
        }),
      ).then((r) => r.text());
      expect(res).toMatch(/^SUCCEED/);
      expect(await balance()).toBe(100000);
      const { rows: notes } = await database.query<{ title: string }>(
        'select title from public.notifications where user_id = $1 order by created_at desc limit 1',
        [signup.user!.id],
      );
      expect(notes[0]!.title).toBe('จ่ายบิลไม่สำเร็จ');
    } finally {
      globalThis.fetch = realFetch;
      for (const k of [
        'WEPAY_USERNAME',
        'WEPAY_PASSWORD',
        'WEPAY_CALLBACK_SECRET',
        'WEPAY_API_URL',
      ])
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      clearWepayCatalogCache();
      await call('PUT', '/admin/settings/game_topup', adminToken, {
        enabled: false,
        markup_percent: 5,
        review_after_minutes: 30,
      });
      await database.exec(
        "update public.products set status = 'archived' where slug = 'bill-mea'",
      );
    }
  });

  it('premium apps: template, rules, multi-form stock split by screen, buy now without reservation', async () => {
    // ---- เตรียมสินค้า + แพ็กเกจ (ส่งทันที โหมดสต๊อก) ----
    const database = await localDb();
    const { rows: cat } = await database.query<{ id: string }>(
      "insert into public.categories (slug, name) values ('premium-apps', 'แอปพรีเมียม') returning id",
    );
    const { rows: prod } = await database.query<{ id: string }>(
      `insert into public.products (category_id, slug, name, status) values ($1, 'netflix-share', 'Netflix จอหาร', 'active') returning id`,
      [cat[0]!.id],
    );
    const productId = prod[0]!.id;
    const { rows: vr } = await database.query<{ id: string }>(
      `insert into public.product_variants (product_id, code, name, sale_price_satang, duration_days)
       values ($1, 'share30', 'จอหาร 30 วัน', 5000, 30) returning id`,
      [productId],
    );
    const variantId = vr[0]!.id;

    // ---- แม่แบบฟอร์ม: ช่องหลังบ้าน (อีเมล รหัสผ่าน จอ PIN รายจอ วันหมดอายุ) + ช่องที่ลูกค้ากรอกก่อนซื้อ ----
    const tpl = await call('POST', '/admin/premium/templates', adminToken, {
      name: 'Netflix จอหาร',
      fields: [
        { key: 'email', kind: 'email', label: 'อีเมล', required: true },
        { key: 'password', kind: 'password', label: 'รหัสผ่าน', required: true },
        { key: 'screen', kind: 'slot', label: 'จอ' },
        {
          key: 'pin',
          kind: 'pin',
          label: 'PIN',
          required: true,
          per_slot: true,
        },
        { key: 'expires', kind: 'expires_at', label: 'หมดอายุ' },
        { key: 'contact', kind: 'email', label: 'อีเมลติดต่อ', audience: 'buyer' },
      ],
    });
    expect(tpl.status, JSON.stringify(tpl.body)).toBe(201);
    const templateId = (tpl.body!.data as { id: string }).id;
    // ช่องที่ลูกค้ากรอกไม่ได้ (รหัสผ่าน) → ไม่รับ
    expect(
      (
        await call('POST', '/admin/premium/templates', adminToken, {
          name: 'ผิด',
          fields: [
            { key: 'pw', kind: 'password', label: 'รหัส', audience: 'buyer' },
          ],
        })
      ).status,
    ).toBe(400);

    // ---- คลังกฎ (ทรัพยากรหลังบ้าน) ----
    const ruleIds: string[] = [];
    for (const [title, phase] of [
      ['วิธีเข้าสู่ระบบ', 'after'],
      ['เงื่อนไขก่อนซื้อ', 'before'],
    ] as const) {
      const r = await call('POST', '/admin/r/rule_sets', adminToken, {
        title,
        body: `${title} ฉบับแรก`,
        phase,
        active: true,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      ruleIds.push((r.body!.data as { id: string }).id);
    }
    const setup = await call(
      'PUT',
      `/admin/premium/variants/${variantId}/setup`,
      adminToken,
      {
        form_template_id: templateId,
        rule_set_ids: ruleIds,
        expiry_mode: 'fixed',
        claim_days: 7,
      },
    );
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);

    // ---- เพิ่มสต๊อก 2 ฟอร์ม: ฟอร์ม 1 ติ๊กจอ 2,3,4,5 / ฟอร์ม 2 ไม่มีหมายเลขจอ ขาดรหัสผ่าน (เป็นร่าง) ----
    const far = new Date(Date.now() + 90 * 86_400_000)
      .toISOString()
      .slice(0, 16);
    const stockBody = {
      variant_id: variantId,
      receipt: {
        client_key: crypto.randomUUID(),
        source: 'ร้านส่ง A',
        cost_satang: 20000,
        customer_note: 'ห้ามเปลี่ยนรหัส',
      },
      forms: [
        {
          client_key: crypto.randomUUID(),
          values: {
            email: 'fam1@mail.test',
            password: 'Secr3t-1',
            expires: far,
          },
          slots: [5, 2, 4, 3],
          pins: { '2': '1111', '3': '2222', '4': '3333', '5': '4444' },
        },
        {
          client_key: crypto.randomUUID(),
          values: { email: 'fam2@mail.test', expires: far },
        },
      ],
    };
    const preview = await call('POST', '/admin/premium/stock', adminToken, {
      ...stockBody,
      dry_run: true,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect((preview.body!.data as { summary: unknown }).summary).toMatchObject({
      forms: 2,
      units: 5,
      ready: 4,
      draft: 1,
      problems: [{ form_no: 2, message: expect.stringContaining('รหัสผ่าน') }],
    });
    const unitCount = async () =>
      Number(
        (
          await database.query<{ n: string }>(
            'select count(*) as n from public.inventory where variant_id = $1',
            [variantId],
          )
        ).rows[0]!.n,
      );
    expect(await unitCount()).toBe(0); // ดูสรุปเฉยๆ ไม่บันทึก
    const saved = await call(
      'POST',
      '/admin/premium/stock',
      adminToken,
      stockBody,
    );
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((saved.body!.data as { saved: unknown }).saved).toMatchObject({
      sets_created: 2,
      units_created: 5,
      ready: 4,
      draft: 1,
    });
    // กดบันทึกซ้ำ → ไม่สร้างเพิ่ม
    const again = await call(
      'POST',
      '/admin/premium/stock',
      adminToken,
      stockBody,
    );
    expect((again.body!.data as { saved: unknown }).saved).toMatchObject({
      sets_created: 0,
      sets_existing: 2,
      units_created: 0,
    });
    expect(await unitCount()).toBe(5);
    const { rows: slots } = await database.query<{ slot: number }>(
      "select slot from public.inventory where variant_id = $1 and status = 'available' order by slot",
      [variantId],
    );
    expect(slots.map((s) => s.slot)).toEqual([2, 3, 4, 5]);
    // จอซ้ำในฟอร์มเดียวกัน → ไม่รับ
    expect(
      (
        await call('POST', '/admin/premium/stock', adminToken, {
          ...stockBody,
          receipt: { client_key: crypto.randomUUID() },
          forms: [
            { client_key: crypto.randomUUID(), values: {}, slots: [1, 1] },
          ],
        })
      ).status,
    ).toBe(400);
    // คัดลอกรอบรับเข้า: มีโครงจอ/อีเมล แต่ไม่มีรหัสผ่านหรือ PIN
    const receipts = (
      await call(
        'GET',
        `/admin/premium/receipts?variant=${variantId}`,
        adminToken,
      )
    ).body!.data as {
      forms: { slots: number[]; values: Record<string, string> }[];
    }[];
    expect(receipts[0]!.forms[0]).toEqual({
      slots: [5, 2, 4, 3],
      values: { email: 'fam1@mail.test' },
    });
    expect(JSON.stringify(receipts)).not.toContain('Secr3t');

    // ---- หน้าร้าน: ข้อมูลก่อนซื้อ (ไม่มีค่าจริง) ----
    const available = async () =>
      (
        (await call('GET', `/premium/products/${productId}`)).body!.data as {
          available: number;
        }[]
      )[0]!.available;
    const info = (await call('GET', `/premium/products/${productId}`)).body!
      .data as {
      available: number;
      buyer_fields: { key: string }[];
      rules: { title: string }[];
    }[];
    expect(info[0]).toMatchObject({
      available: 4,
      buyer_fields: [{ key: 'contact' }],
      rules: [{ title: 'เงื่อนไขก่อนซื้อ' }],
    });
    expect(JSON.stringify(info)).not.toContain('Secr3t');

    // ---- ลูกค้า ----
    const member = async (email: string, balance: number) => {
      const { data } = await browser().auth.signUp({
        email,
        password: 'premium-pass-123',
      });
      await database.query(
        'update public.profiles set balance_satang = $2 where id = $1',
        [data.user!.id, balance],
      );
      return { token: data.session!.access_token, id: data.user!.id };
    };
    const balanceOf = async (id: string) =>
      Number(
        (
          await database.query<{ b: string }>(
            'select balance_satang as b from public.profiles where id = $1',
            [id],
          )
        ).rows[0]!.b,
      );
    const buy = (
      token: string,
      quantity: number,
      key = crypto.randomUUID(),
      inputs = {},
    ) =>
      call('POST', '/premium/buy', token, {
        variant_id: variantId,
        quantity,
        inputs,
        idempotency_key: key,
      });

    const a = await member('premium-a@test.local', 20000);
    // ใส่ตะกร้าไม่จอง/ไม่ลดสต๊อก · ชำระผ่านตะกร้าไม่ได้ (เส้นทางนั้นจองสต๊อก)
    expect(
      (
        await call('POST', '/cart', a.token, {
          variant_id: variantId,
          quantity: 1,
        })
      ).status,
    ).toBeLessThan(300);
    expect(await available()).toBe(4);
    const viaCart = await call('POST', '/orders', a.token, {
      payment_method: 'wallet',
      email: 'premium-a@test.local',
      accept_terms: true,
      idempotency_key: crypto.randomUUID(),
    });
    expect(viaCart.body?.error?.code).toBe('premium_buy_now_only');
    expect(await available()).toBe(4);
    await call('DELETE', '/cart', a.token).catch(() => undefined);

    // อีเมลที่ลูกค้ากรอกผิดรูปแบบ → ไม่หักเงิน
    expect(
      (await buy(a.token, 1, undefined, { contact: 'not-an-email' })).status,
    ).toBe(422);
    // ซื้อ 2 ที่ → หักเงินถูก ได้ 2 หน่วยจากชุดเดียวกัน เหลือ 2
    const key = crypto.randomUUID();
    const bought = await buy(a.token, 2, key, { contact: 'me@buyer.test' });
    expect(bought.status, JSON.stringify(bought.body)).toBe(201);
    const order = bought.body!.data as {
      order_id: string;
      amount_satang: number;
      status: string;
      existing: boolean;
    };
    expect(order).toMatchObject({
      amount_satang: 10000,
      status: 'delivered',
      existing: false,
    });
    expect(await balanceOf(a.id)).toBe(10000);
    expect(await available()).toBe(2);
    // กดซ้ำ/เน็ตหลุดแล้วส่งใหม่ด้วย key เดิม → ออเดอร์เดิม ไม่หักซ้ำ
    const retry = await buy(a.token, 2, key, { contact: 'me@buyer.test' });
    expect(retry.body!.data).toMatchObject({
      order_id: order.order_id,
      existing: true,
    });
    expect(await balanceOf(a.id)).toBe(10000);
    expect(await available()).toBe(2);

    // ข้อมูลรับสินค้า: 2 การ์ด (จอ 2, 3) PIN ตามจอ + กฎหลังซื้อ + ข้อมูลที่ลูกค้ากรอก
    type Delivery = {
      items: {
        buyer_inputs: { value: string }[];
        claim_until: string | null;
        rules: { title: string; body: string }[];
        units: {
          slot: number;
          account_expires_at: string;
          fields: { key: string; value: string; secret: boolean }[];
        }[];
      }[];
    };
    const delivery = async (token: string) =>
      call('GET', `/premium/orders/${order.order_id}/delivery`, token);
    const d = (await delivery(a.token)).body!.data as Delivery;
    expect(d.items[0]!.units.map((u) => u.slot)).toEqual([2, 3]);
    const pin = (u: Delivery['items'][0]['units'][0]) =>
      u.fields.find((f) => f.key === 'pin');
    expect(d.items[0]!.units.map((u) => pin(u)!.value)).toEqual([
      '1111',
      '2222',
    ]);
    expect(pin(d.items[0]!.units[0]!)!.secret).toBe(true);
    expect(
      d.items[0]!.units[0]!.fields.find((f) => f.key === 'receipt_note')?.value,
    ).toBe('ห้ามเปลี่ยนรหัส');
    expect(d.items[0]!.units[0]!.account_expires_at).toBeTruthy();
    expect(d.items[0]!.claim_until).toBeTruthy();
    expect(d.items[0]!.buyer_inputs[0]!.value).toBe('me@buyer.test');
    expect(d.items[0]!.rules).toEqual([
      expect.objectContaining({
        title: 'วิธีเข้าสู่ระบบ',
        body: 'วิธีเข้าสู่ระบบ ฉบับแรก',
      }),
    ]);

    // ของมี 2 แต่ขอ 3 → ไม่หักเงิน ไม่ตัดสต๊อก แจ้งจำนวนที่เหลือ
    const tooMany = await buy(a.token, 3);
    expect(tooMany.status).toBe(409);
    expect(tooMany.body?.error).toMatchObject({
      code: 'out_of_stock',
      details: { available: 2 },
    });
    expect(await balanceOf(a.id)).toBe(10000);
    expect(await available()).toBe(2);
    // เงินไม่พอ → ไม่หักเงิน ไม่ตัดสต๊อก
    const poor = await member('premium-poor@test.local', 4000);
    const noMoney = await buy(poor.token, 1);
    expect(noMoney.body?.error?.code).toBe('insufficient_balance');
    expect(await balanceOf(poor.id)).toBe(4000);
    expect(await available()).toBe(2);
    const { rows: stuck } = await database.query<{ n: string }>(
      "select count(*) as n from public.inventory where variant_id = $1 and status = 'reserved'",
      [variantId],
    );
    expect(Number(stuck[0]!.n)).toBe(0); // ไม่มีหน่วยค้างจอง

    // ---- ซื้อจอสุดท้ายพร้อมกันสองคน → สำเร็จคนเดียว อีกคนไม่ถูกหักเงิน ----
    expect((await buy(a.token, 1)).status).toBe(201); // เหลือ 1
    const c1 = await member('premium-c1@test.local', 5000);
    const c2 = await member('premium-c2@test.local', 5000);
    const race = await Promise.all([buy(c1.token, 1), buy(c2.token, 1)]);
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
    expect([await balanceOf(c1.id), await balanceOf(c2.id)].sort()).toEqual([
      0, 5000,
    ]);
    expect(await available()).toBe(0);

    // ---- คนอื่นเปิดข้อมูลรับสินค้าไม่ได้ · แก้กฎภายหลังไม่เปลี่ยนกฎของออเดอร์เดิม ----
    expect((await delivery(poor.token)).status).toBe(404);
    expect((await delivery(adminToken)).status).toBe(200); // แอดมิน orders.manage
    await call('PATCH', `/admin/r/rule_sets/${ruleIds[0]}`, adminToken, {
      title: 'วิธีเข้าสู่ระบบ',
      body: 'ข้อความใหม่หลังแก้',
      phase: 'after',
      active: true,
    });
    const { rows: ver } = await database.query<{ version: number }>(
      'select version from public.rule_sets where id = $1',
      [ruleIds[0]],
    );
    expect(ver[0]!.version).toBe(2);
    expect(
      ((await delivery(a.token)).body!.data as Delivery).items[0]!.rules[0]!
        .body,
    ).toBe('วิธีเข้าสู่ระบบ ฉบับแรก');

    // ---- หลังบ้าน: รายการหน่วย + แก้ชุดร่างให้ครบ → พร้อมขาย · พักชุด → ดูออเดอร์ที่ได้รับผลกระทบ ----
    const units = (
      await call('GET', `/admin/premium/units?variant=${variantId}`, adminToken)
    ).body!.data as {
      counts: Record<string, number>;
      sets: { id: string; form_no: number }[];
    };
    expect(units.counts).toMatchObject({ delivered: 4, draft: 1 });
    const draftSet = units.sets.find((s) => s.form_no === 2)!;
    const fixed = await call(
      'PUT',
      `/admin/premium/sets/${draftSet.id}`,
      adminToken,
      {
        values: {
          email: 'fam2@mail.test',
          password: 'Pw-2',
          pin: '9999',
          expires: far,
        },
      },
    );
    expect(fixed.body!.data).toMatchObject({ changed: 1 });
    expect(await available()).toBe(1);
    const firstSet = units.sets.find((s) => s.form_no === 1)!;
    const paused = await call(
      'POST',
      `/admin/premium/sets/${draftSet.id}/pause`,
      adminToken,
      { paused: true },
    );
    expect(paused.body!.data).toMatchObject({ units: 1 });
    expect(await available()).toBe(0);
    const affected = await call(
      'POST',
      `/admin/premium/sets/${firstSet.id}/pause`,
      adminToken,
      { paused: true },
    );
    expect(
      (
        affected.body!.data as { affected_orders: { id: string }[] }
      ).affected_orders.map((o) => o.id),
    ).toContain(order.order_id);
    // ลูกค้าเปิดดูแอดมิน endpoint ไม่ได้
    expect(
      (await call('GET', `/admin/premium/units?variant=${variantId}`, a.token))
        .status,
    ).toBe(403);

    // คัดลอกสินค้า → ร่างใหม่ พร้อมแพ็กเกจ/แม่แบบ ไม่มีสต๊อก
    const copy = await call(
      'POST',
      `/admin/premium/products/${productId}/copy`,
      adminToken,
    );
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    const { rows: copied } = await database.query<{
      status: string;
      tpl: string;
      n: string;
    }>(
      `select p.status, v.form_template_id as tpl,
              (select count(*) from public.inventory i where i.variant_id = v.id) as n
         from public.products p join public.product_variants v on v.product_id = p.id where p.id = $1`,
      [(copy.body!.data as { id: string }).id],
    );
    expect(copied[0]).toMatchObject({ status: 'draft', tpl: templateId });
    expect(Number(copied[0]!.n)).toBe(0);
    await database.exec(
      "update public.products set status = 'archived' where id in (select id from public.products where slug like 'netflix-share%')",
    );
  });

  it('premium phase 2: notify queue survives failures, admin swaps the claimed unit, worklist, bulk, duplicates, low-stock alert', async () => {
    const database = await localDb();
    const { jobs } = await import('../../jobs');
    const { outboxHandlers } =
      await import('../../modules/premium/premium.outbox');
    const { rows: cat } = await database.query<{ id: string }>(
      "insert into public.categories (slug, name) values ('premium-p2', 'พรีเมียม 2') returning id",
    );
    const { rows: prod } = await database.query<{ id: string }>(
      "insert into public.products (category_id, slug, name, status) values ($1, 'yt-family', 'YouTube Family', 'active') returning id",
      [cat[0]!.id],
    );
    const productId = prod[0]!.id;
    const { rows: vr } = await database.query<{ id: string }>(
      `insert into public.product_variants (product_id, code, name, sale_price_satang, duration_days)
       values ($1, 'yt30', 'ครอบครัว 30 วัน', 3000, 30) returning id`,
      [productId],
    );
    const variantId = vr[0]!.id;
    const tpl = await call('POST', '/admin/premium/templates', adminToken, {
      name: 'YouTube',
      fields: [
        { key: 'email', kind: 'email', label: 'อีเมล', required: true },
        { key: 'password', kind: 'password', label: 'รหัสผ่าน', required: true },
        { key: 'screen', kind: 'slot', label: 'จอ' },
        { key: 'expires', kind: 'expires_at', label: 'หมดอายุ' },
      ],
    });
    const templateId = (tpl.body!.data as { id: string }).id;
    await call(
      'PUT',
      `/admin/premium/variants/${variantId}/setup`,
      adminToken,
      {
        form_template_id: templateId,
        expiry_mode: 'fixed',
        claim_days: 7,
      },
    );
    const far = new Date(Date.now() + 120 * 86_400_000)
      .toISOString()
      .slice(0, 16);
    const saved = await call('POST', '/admin/premium/stock', adminToken, {
      variant_id: variantId,
      receipt: { client_key: crypto.randomUUID() },
      forms: [
        {
          client_key: crypto.randomUUID(),
          values: { email: 'a@yt.test', password: 'PwA', expires: far },
          slots: [1, 2],
        },
        {
          client_key: crypto.randomUUID(),
          values: { email: 'b@yt.test', password: 'PwB', expires: far },
          slots: [1],
        },
      ],
    });
    expect((saved.body!.data as { saved: { ready: number } }).saved.ready).toBe(
      3,
    );
    const available = async () =>
      (
        (await call('GET', `/premium/products/${productId}`)).body!.data as {
          available: number;
        }[]
      )[0]!.available;

    const { data: signed } = await browser().auth.signUp({
      email: 'p2-buyer@test.local',
      password: 'premium-pass-123',
    });
    const buyer = { token: signed.session!.access_token, id: signed.user!.id };
    await database.query(
      'update public.profiles set balance_satang = 10000 where id = $1',
      [buyer.id],
    );

    // ---- แจ้งเตือนล้มเหลว: ซื้อสำเร็จ ส่งมอบได้ งานค้างในคิวรอลองใหม่ ----
    const original = outboxHandlers.order_paid!;
    outboxHandlers.order_paid = () =>
      Promise.reject(new Error('mail server down'));
    const bought = await call('POST', '/premium/buy', buyer.token, {
      variant_id: variantId,
      quantity: 1,
      idempotency_key: crypto.randomUUID(),
    });
    outboxHandlers.order_paid = original;
    expect(bought.status, JSON.stringify(bought.body)).toBe(201);
    const orderId = (bought.body!.data as { order_id: string }).order_id;
    const delivery = async () =>
      (await call('GET', `/premium/orders/${orderId}/delivery`, buyer.token))
        .body!.data as {
        items: {
          can_claim: boolean;
          units: {
            unit_id: string;
            under_review: boolean;
            fields: { key: string; value: string }[];
          }[];
        }[];
      };
    expect((await delivery()).items[0]!.units).toHaveLength(1);
    const outbox = async () =>
      (
        await database.query<{
          status: string;
          attempts: number;
          last_error: string | null;
        }>(
          "select status, attempts, last_error from public.outbox where kind = 'order_paid' and ref_id = $1",
          [orderId],
        )
      ).rows[0]!;
    expect(await outbox()).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'mail server down',
    });
    const notes = async () =>
      Number(
        (
          await database.query<{ n: string }>(
            'select count(*) as n from public.notifications where user_id = $1 and link = $2',
            [buyer.id, `/account/orders/${orderId}`],
          )
        ).rows[0]!.n,
      );
    expect(await notes()).toBe(0);
    // ถึงเวลาลองใหม่ → cron outbox ส่งสำเร็จ
    await database.query(
      'update public.outbox set next_at = now() where ref_id = $1',
      [orderId],
    );
    expect(await jobs.outbox()).toMatchObject({ done: 1, failed: 0 });
    expect(await outbox()).toMatchObject({ status: 'done', attempts: 2 });
    expect(await notes()).toBe(1);
    expect(await jobs.outbox()).toMatchObject({ done: 0 }); // ไม่ส่งซ้ำ

    // ---- แจ้งเคลม: หน่วยเดิมรอตรวจ → แอดมินเปลี่ยนเฉพาะหน่วยนั้น (ระบบไม่เปลี่ยนเอง) ----
    const first = (await delivery()).items[0]!;
    expect(first.can_claim).toBe(true);
    const firstUnit = first.units[0]!;
    const firstEmail = firstUnit.fields.find((f) => f.key === 'email')!.value;
    const { data: other } = await browser().auth.signUp({
      email: 'p2-other@test.local',
      password: 'premium-pass-123',
    });
    expect(
      (
        await call(
          'POST',
          `/premium/units/${firstUnit.unit_id}/claim`,
          other.session!.access_token,
          { reason: 'ขอดูหน่อย' },
        )
      ).status,
    ).toBe(404);
    const claim = await call(
      'POST',
      `/premium/units/${firstUnit.unit_id}/claim`,
      buyer.token,
      { reason: 'รหัสผ่านถูกเปลี่ยน' },
    );
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    expect(claim.body!.data).toMatchObject({ replaced: false });
    expect(
      (await delivery()).items[0]!.units.map((u) => u.under_review),
    ).toEqual([true]);
    expect((await delivery()).items[0]!.units[0]!.fields).toEqual([]); // ไม่แสดงค่าเดิมระหว่างตรวจ
    expect(await available()).toBe(2); // ยังไม่ตัดสต๊อกจนแอดมินเปลี่ยน
    expect(
      (
        await call(
          'POST',
          `/premium/units/${firstUnit.unit_id}/claim`,
          buyer.token,
          { reason: 'ซ้ำ' },
        )
      ).body?.error?.code,
    ).toBe('claim_exists');

    type Work = {
      problems: { id: string; order_id: string; status: string }[];
      claims: {
        id: string;
        old_slot: number | null;
        order_no: string;
        variant_id: string;
      }[];
      review_units: { id: string }[];
      low_stock: { variant_id: string; available: number }[];
      expiring: { set_id: string }[];
    };
    const work = async () =>
      (await call('GET', '/admin/premium/worklist', adminToken)).body!
        .data as Work;
    const w1 = await work();
    expect(w1.claims).toHaveLength(1);
    expect(w1.claims[0]).toMatchObject({ variant_id: variantId });
    expect(
      (await call('GET', '/admin/premium/worklist', buyer.token)).status,
    ).toBe(403);
    const claimId = w1.claims[0]!.id;
    expect(
      (
        await call(
          'POST',
          `/admin/premium/claims/${claimId}/replace`,
          buyer.token,
          {},
        )
      ).status,
    ).toBe(403);

    // แอดมินกด "ส่งชิ้นใหม่ (อัตโนมัติ)" → ได้จอจากชุดอื่นก่อน · หน่วยเดิมยังรอตรวจ (ไม่กลับมาขายเอง)
    const replaced = await call(
      'POST',
      `/admin/premium/claims/${claimId}/replace`,
      adminToken,
      {},
    );
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
    const afterReplace = (await delivery()).items[0]! as unknown as {
      units: {
        unit_id: string;
        under_review: boolean;
        replacement: boolean;
        fields: { key: string; value: string }[];
      }[];
      claims: {
        status: string;
        old_slot: number | null;
        new_slot: number | null;
      }[];
    };
    expect(afterReplace.units).toHaveLength(1);
    expect(afterReplace.units[0]).toMatchObject({
      under_review: false,
      replacement: true,
    });
    expect(
      afterReplace.units[0]!.fields.find((f) => f.key === 'email')!.value,
    ).not.toBe(firstEmail);
    expect(afterReplace.claims).toEqual([
      expect.objectContaining({ status: 'replaced', new_slot: 1 }),
    ]);
    expect(await available()).toBe(1);
    const { rows: oldUnit } = await database.query<{ status: string }>(
      'select status from public.inventory where id = $1',
      [firstUnit.unit_id],
    );
    expect(oldUnit[0]!.status).toBe('review');
    expect(
      (
        await call(
          'POST',
          `/admin/premium/claims/${claimId}/replace`,
          adminToken,
          {},
        )
      ).body?.error?.code,
    ).toBe('claim_not_pending');
    const { rows: claims } = await database.query<{ status: string }>(
      'select c.status from public.warranty_claims c join public.order_items oi on oi.id = c.order_item_id where oi.order_id = $1',
      [orderId],
    );
    expect(claims.map((c) => c.status)).toEqual(['replaced']);
    expect((await work()).review_units.map((u) => u.id)).toEqual([
      firstUnit.unit_id,
    ]);

    // เคลมชิ้นทดแทน → แอดมินไม่อนุมัติ → ชิ้นเดิมกลับมาใช้ได้ + ประวัติ 2 รายการ
    const replacementId = afterReplace.units[0]!.unit_id;
    await call('POST', `/premium/units/${replacementId}/claim`, buyer.token, {
      reason: 'เข้าไม่ได้',
    });
    const claim2 = (await work()).claims[0]!.id;
    expect(
      (
        await call(
          'POST',
          `/admin/premium/claims/${claim2}/reject`,
          adminToken,
          { note: '' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          'POST',
          `/admin/premium/claims/${claim2}/reject`,
          adminToken,
          { note: 'ทดสอบแล้วเข้าได้ปกติ' },
        )
      ).status,
    ).toBe(200);
    const afterReject = (await delivery())
      .items[0]! as unknown as typeof afterReplace;
    expect(afterReject.units.map((u) => u.under_review)).toEqual([false]);
    expect(afterReject.claims.map((c) => c.status)).toEqual([
      'replaced',
      'rejected',
    ]);

    // ---- อัปเดตหลายรายการ: ตรวจจอเดิมแล้วขายต่อ · พักขาย/เปิดขาย ข้ามจอที่ขายแล้ว ----
    const bulk = (body: unknown) =>
      call('POST', '/admin/premium/units/bulk', adminToken, body);
    expect(
      (await bulk({ ids: [firstUnit.unit_id], action: 'reviewed' })).body!.data,
    ).toEqual({ changed: 1, skipped: 0 });
    expect(await available()).toBe(2);
    expect((await work()).review_units).toEqual([]);
    const allIds = (
      await database.query<{ id: string }>(
        'select id from public.inventory where variant_id = $1',
        [variantId],
      )
    ).rows.map((r) => r.id);
    // ---- แจ้งเตือนใกล้หมด: เกณฑ์ 1 → พักจนเหลือ 0 แจ้ง 1 ครั้ง · เติมกลับรีเซ็ต แจ้งใหม่ได้ ----
    const { rows: adminRow } = await database.query<{ id: string }>(
      "select id from auth.users where email = 'admin@test.local'",
    );
    const stockAlerts = async () =>
      Number(
        (
          await database.query<{ n: string }>(
            "select count(*) as n from public.notifications where user_id = $1 and type = 'stock' and link like $2",
            [adminRow[0]!.id, `%${variantId}%`],
          )
        ).rows[0]!.n,
      );
    await database.query(
      'update public.product_variants set low_stock_threshold = 1 where id = $1',
      [variantId],
    );
    // ขายจอแรกตอนต้นเทสต์ (เกณฑ์เดิม 3) แจ้งไปแล้ว 1 ครั้ง → ยังไม่แจ้งซ้ำจนกว่าจะเติมเกินเกณฑ์
    const before = await stockAlerts();
    expect(before).toBe(1);
    expect((await bulk({ ids: allIds, action: 'pause' })).body!.data).toEqual({
      changed: 2,
      skipped: 1,
    });
    expect(await available()).toBe(0);
    expect(await stockAlerts()).toBe(1);
    expect((await work()).low_stock.map((v) => v.variant_id)).toContain(
      variantId,
    );
    expect((await bulk({ ids: allIds, action: 'resume' })).body!.data).toEqual({
      changed: 2,
      skipped: 1,
    });
    expect(await available()).toBe(2); // 2 > เกณฑ์ 1 → รีเซ็ต
    await bulk({ ids: allIds, action: 'pause' });
    expect(await stockAlerts()).toBe(2); // หมดอีกรอบ แจ้งใหม่
    await bulk({ ids: allIds, action: 'resume' });
    expect((await work()).low_stock.map((v) => v.variant_id)).not.toContain(
      variantId,
    );

    // ---- ตรวจรายการซ้ำก่อนบันทึก: ซ้ำในชุดที่ส่ง + ซ้ำกับสต๊อกเดิม → บันทึกจริงถูกปฏิเสธ ----
    const dupForms = {
      variant_id: variantId,
      receipt: { client_key: crypto.randomUUID() },
      forms: [
        {
          client_key: crypto.randomUUID(),
          values: { email: 'A@yt.test', password: 'x', expires: far },
          slots: [2, 3],
        },
        {
          client_key: crypto.randomUUID(),
          values: { email: 'new@yt.test', password: 'y', expires: far },
          slots: [4],
        },
        {
          client_key: crypto.randomUUID(),
          values: { email: 'new@yt.test', password: 'y', expires: far },
          slots: [4],
        },
      ],
    };
    const dry = await call('POST', '/admin/premium/stock', adminToken, {
      ...dupForms,
      dry_run: true,
    });
    expect(
      (dry.body!.data as { summary: { duplicates: unknown[] } }).summary
        .duplicates,
    ).toEqual([
      expect.objectContaining({
        form_no: 1,
        slot: 2,
        where: 'stock',
        value: 'a@yt.test',
      }),
      expect.objectContaining({ form_no: 3, slot: 4, where: 'batch' }),
    ]);
    const rejected = await call(
      'POST',
      '/admin/premium/stock',
      adminToken,
      dupForms,
    );
    expect(rejected.status).toBe(409);
    expect(rejected.body?.error?.code).toBe('duplicate_stock');

    // ---- ส่งแจ้งเตือนใหม่จากงานค้าง: ไม่หักเงิน/ไม่สร้างออเดอร์ซ้ำ ----
    const balance = async () =>
      Number(
        (
          await database.query<{ b: string }>(
            'select balance_satang as b from public.profiles where id = $1',
            [buyer.id],
          )
        ).rows[0]!.b,
      );
    const bal = await balance();
    await database.query(
      "update public.outbox set status = 'failed', attempts = 5 where ref_id = $1",
      [orderId],
    );
    const problem = (await work()).problems.find(
      (p) => p.order_id === orderId,
    )!;
    expect(problem).toMatchObject({ status: 'failed' });
    const retried = await call(
      'POST',
      `/admin/premium/outbox/${problem.id}/retry`,
      adminToken,
    );
    expect(retried.body!.data).toMatchObject({ status: 'done' });
    expect(await balance()).toBe(bal);
    expect(
      (await work()).problems.find((p) => p.order_id === orderId),
    ).toBeUndefined();
    const third = (await delivery()).items[0]!.units[0]!;

    // ---- แจ้งลูกค้าทั้งชุด (ชุดของชิ้นทดแทน: ลูกค้าคนนี้คนเดียว) ----
    const units = (
      await call('GET', `/admin/premium/units?variant=${variantId}`, adminToken)
    ).body!.data as {
      sets: { id: string; form_no: number }[];
    };
    // ชิ้นทดแทนมาจากชุดอื่น (อีเมลคนละตัวกับชิ้นแรก) · จอเดิมคืนสต๊อกแล้ว ไม่ผูกออเดอร์
    const setA = units.sets.find(
      (x) => x.form_no === (firstEmail === 'a@yt.test' ? 2 : 1),
    )!;
    const notified = await call(
      'POST',
      `/admin/premium/sets/${setA.id}/notify`,
      adminToken,
      {
        title: 'บัญชี YouTube มีปัญหา',
        message: 'ทีมงานกำลังแก้ไข ขออภัยในความไม่สะดวก',
      },
    );
    expect(notified.body!.data).toMatchObject({ notified: 1 });
    expect(
      (
        await call(
          'POST',
          `/admin/premium/sets/${setA.id}/notify`,
          buyer.token,
          { title: 'x', message: 'y' },
        )
      ).status,
    ).toBe(403);

    // พ้นระยะเคลม → ปฏิเสธ
    await database.query(
      "update public.orders set paid_at = now() - interval '8 days' where id = $1",
      [orderId],
    );
    expect((await delivery()).items[0]!.can_claim).toBe(false);
    await database.query(
      "update public.inventory set status = 'delivered' where id = $1",
      [third.unit_id],
    );
    expect(
      (
        await call(
          'POST',
          `/premium/units/${third.unit_id}/claim`,
          buyer.token,
          { reason: 'ช้าไป' },
        )
      ).body?.error?.code,
    ).toBe('claim_closed');
    await database.exec(
      "update public.products set status = 'archived' where slug = 'yt-family'",
    );
  });

  it('premium phase 3: renew same screen, reseller price + quota, direct pay waits for stock, provider connector, reminders, telegram queue, report', async () => {
    const database = await localDb();
    const { jobs } = await import('../../jobs');
    const { allocateFromProvider, signBody } =
      await import('../../modules/premium/premium.provider');
    const { rows: cat } = await database.query<{ id: string }>(
      "insert into public.categories (slug, name) values ('premium-p3', 'พรีเมียม 3') returning id",
    );
    const { rows: prod } = await database.query<{ id: string }>(
      "insert into public.products (category_id, slug, name, status) values ($1, 'disney-share', 'Disney+ จอหาร', 'active') returning id",
      [cat[0]!.id],
    );
    const productId = prod[0]!.id;
    const { rows: vr } = await database.query<{ id: string }>(
      `insert into public.product_variants (product_id, code, name, sale_price_satang, cost_price_satang, duration_days, renewable)
       values ($1, 'dp30', 'จอหาร 30 วัน', 5000, 1000, 30, true) returning id`,
      [productId],
    );
    const variantId = vr[0]!.id;
    const tpl = await call('POST', '/admin/premium/templates', adminToken, {
      name: 'Disney+',
      fields: [
        { key: 'email', kind: 'email', label: 'อีเมล', required: true },
        { key: 'password', kind: 'password', label: 'รหัสผ่าน', required: true },
        { key: 'screen', kind: 'slot', label: 'จอ' },
        { key: 'expires', kind: 'expires_at', label: 'หมดอายุ' },
      ],
    });
    const templateId = (tpl.body!.data as { id: string }).id;
    const setup = (body: Record<string, unknown>) =>
      call('PUT', `/admin/premium/variants/${variantId}/setup`, adminToken, {
        form_template_id: templateId,
        rule_set_ids: [],
        expiry_mode: 'from_paid',
        claim_days: 3,
        ...body,
      });
    expect((await setup({})).status).toBe(200);

    // Telegram เปิดไว้ (ยังไม่ตั้ง token → งานคิวลองใหม่ ไม่กระทบการขาย)
    await database.query(
      `update public.store_settings set value = value || '{"enabled": true, "chat_id": "-100123"}'::jsonb where key = 'telegram'`,
    );

    // สต๊อก: ชุด A (บัญชีใช้ได้ 90 วัน) จอ 1–3 · ชุด B (ใช้ได้ 40 วัน) จอ 4
    const days = (n: number) =>
      new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 16);
    const addStock = (
      forms: { slots: number[]; expires: string; email: string }[],
      cost = 20000,
    ) =>
      call('POST', '/admin/premium/stock', adminToken, {
        variant_id: variantId,
        receipt: {
          client_key: crypto.randomUUID(),
          source: 'ร้านส่ง P3',
          cost_satang: cost,
        },
        forms: forms.map((f) => ({
          client_key: crypto.randomUUID(),
          values: { email: f.email, password: 'Disn3y-pw', expires: f.expires },
          slots: f.slots,
        })),
      });
    const stock1 = await addStock([
      { slots: [1, 2, 3], expires: days(90), email: 'acc-a@mail.test' },
      { slots: [4], expires: days(40), email: 'acc-b@mail.test' },
    ]);
    expect(stock1.status, JSON.stringify(stock1.body)).toBe(200);

    const member = async (email: string, balance: number) => {
      const { data } = await browser().auth.signUp({
        email,
        password: 'premium-pass-123',
      });
      await database.query(
        'update public.profiles set balance_satang = $2 where id = $1',
        [data.user!.id, balance],
      );
      return { token: data.session!.access_token, id: data.user!.id };
    };
    const balanceOf = async (id: string) =>
      Number(
        (
          await database.query<{ b: string }>(
            'select balance_satang as b from public.profiles where id = $1',
            [id],
          )
        ).rows[0]!.b,
      );
    const buy = (
      token: string,
      quantity: number,
      variant = variantId,
      key = crypto.randomUUID(),
    ) =>
      call('POST', '/premium/buy', token, {
        variant_id: variant,
        quantity,
        inputs: {},
        idempotency_key: key,
      });
    type Unit = {
      unit_id: string;
      slot: number | null;
      account_expires_at: string | null;
      renew: { status: string; until: string; price_satang: number } | null;
      fields: { value: string; secret: boolean; kind: string }[];
    };
    type Delivery = {
      items: {
        waiting: string | null;
        buy_again_href: string | null;
        renewal: { slot: number } | null;
        units: Unit[];
      }[];
    };
    const delivery = async (token: string, orderId: string) =>
      (await call('GET', `/premium/orders/${orderId}/delivery`, token)).body!
        .data as Delivery;

    // ---- 1) ต่ออายุจอเดิม ----
    const a = await member('p3-a@test.local', 30000);
    const first = (await buy(a.token, 1)).body!.data as { order_id: string };
    const d1 = await delivery(a.token, first.order_id);
    // หมดอายุใกล้สุดก่อน → ได้จอ 4 (ชุด B 40 วัน) → ต่ออีก 30 วันเกินอายุบัญชี = เสนอซื้อซ้ำ
    expect(d1.items[0]!.units[0]).toMatchObject({
      slot: 4,
      renew: { status: 'set_ends', price_satang: 5000 },
    });
    expect(d1.items[0]!.buy_again_href).toBe('/products/disney-share');
    const unitB = d1.items[0]!.units[0]!.unit_id;
    const renewB = await call(
      'POST',
      `/premium/units/${unitB}/renew`,
      a.token,
      { idempotency_key: crypto.randomUUID() },
    );
    expect(renewB.body?.error?.code).toBe('renew_set_ends');
    expect(await balanceOf(a.id)).toBe(25000);

    const second = (await buy(a.token, 1)).body!.data as { order_id: string };
    const unitA = (await delivery(a.token, second.order_id)).items[0]!
      .units[0]!;
    expect(unitA).toMatchObject({ slot: 1, renew: { status: 'ok' } });
    const renewKey = crypto.randomUUID();
    const renewed = await call(
      'POST',
      `/premium/units/${unitA.unit_id}/renew`,
      a.token,
      { idempotency_key: renewKey },
    );
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(201);
    const r1 = renewed.body!.data as {
      order_id: string;
      account_expires_at: string;
      existing: boolean;
    };
    expect(r1.existing).toBe(false);
    expect(
      Date.parse(r1.account_expires_at) - Date.parse(unitA.account_expires_at!),
    ).toBeGreaterThan(29 * 86_400_000);
    expect(await balanceOf(a.id)).toBe(15000);
    // ส่งซ้ำด้วย key เดิม = ออเดอร์เดิม ไม่หักซ้ำ ไม่ต่อซ้ำ
    const again = await call(
      'POST',
      `/premium/units/${unitA.unit_id}/renew`,
      a.token,
      { idempotency_key: renewKey },
    );
    expect(again.body!.data).toMatchObject({
      order_id: r1.order_id,
      existing: true,
      account_expires_at: r1.account_expires_at,
    });
    expect(await balanceOf(a.id)).toBe(15000);
    expect(
      (await delivery(a.token, r1.order_id)).items[0]!.renewal,
    ).toMatchObject({ slot: 1 });
    // คนอื่นต่ออายุจอนี้ไม่ได้
    const stranger = await member('p3-x@test.local', 10000);
    expect(
      (
        await call(
          'POST',
          `/premium/units/${unitA.unit_id}/renew`,
          stranger.token,
          { idempotency_key: crypto.randomUUID() },
        )
      ).status,
    ).toBe(404);
    expect(await balanceOf(stranger.id)).toBe(10000);

    // ---- 2) ราคาตัวแทน + โควตาต่อวัน ----
    expect(
      (
        await setup({
          reseller_price_satang: 3000,
          reseller_quota: 2,
          reseller_quota_period: 'day',
        })
      ).status,
    ).toBe(200);
    const rs = await member('p3-reseller@test.local', 20000);
    expect(
      (
        await call('POST', `/admin/customers/${rs.id}/reseller`, adminToken, {
          reseller: true,
        })
      ).status,
    ).toBe(200);
    const prices = (
      await call('GET', `/premium/products/${productId}/me`, rs.token)
    ).body!.data as {
      tier: string;
      final_unit_satang: number;
      quota_left: number | null;
    }[];
    expect(prices[0]).toMatchObject({
      tier: 'reseller',
      final_unit_satang: 3000,
      quota_left: 2,
    });
    // การ์ดสินค้า: ราคาตัวแทนต่ำสุดต่อสินค้า เห็นเฉพาะตัวแทน · ลูกค้าทั่วไป/ไม่ล็อกอินได้ {}
    const cardPrices = (token?: string) =>
      call('GET', `/premium/reseller-prices?ids=${productId},not-a-uuid`, token).then((r) => r.body!.data);
    expect(await cardPrices(rs.token)).toEqual({ [productId]: 3000 });
    expect(await cardPrices(a.token)).toEqual({});
    expect(await cardPrices()).toEqual({});
    // ลูกค้าทั่วไปยังเห็นราคาปลีก ไม่มีโควตา
    expect(
      (
        (await call('GET', `/premium/products/${productId}/me`, a.token)).body!
          .data as unknown[]
      )[0],
    ).toMatchObject({
      tier: 'retail',
      final_unit_satang: 5000,
      quota_left: null,
    });
    const rsBuy = await buy(rs.token, 2);
    expect(rsBuy.body!.data).toMatchObject({ amount_satang: 6000 });
    const overQuota = await buy(rs.token, 1);
    expect(overQuota.status).toBe(409);
    expect(overQuota.body?.error).toMatchObject({
      code: 'reseller_quota',
      details: { quota_left: 0 },
    });
    expect(await balanceOf(rs.id)).toBe(14000);
    // ตัวแทนไม่ใช่พนักงาน: ไม่เข้าหลังบ้าน
    expect(
      (await call('GET', `/admin/premium/units?variant=${variantId}`, rs.token))
        .status,
    ).toBe(403);

    // ---- 3) จ่ายตรง QR/บัตร: ไม่ตั้ง Omise = ปิด · ทาง DB: ไม่จองตอนสร้าง ตัดสต๊อกตอนเงินเข้า ของไม่พอ = รอเติม/คืนเงิน ----
    await database.query(
      `update public.store_settings set value = '{"direct_promptpay": true, "direct_card": true}'::jsonb where key = 'premium'`,
    );
    const info = (await call('GET', `/premium/products/${productId}`)).body!
      .data as {
      available: number | null;
      direct: { promptpay: boolean };
      renewable: boolean;
    }[];
    expect(info[0]).toMatchObject({
      available: 0,
      renewable: true,
      direct: { promptpay: false },
    });
    expect(
      (
        await call('POST', '/premium/buy-direct', a.token, {
          variant_id: variantId,
          quantity: 1,
          inputs: {},
          idempotency_key: crypto.randomUUID(),
          method: 'promptpay',
        })
      ).body?.error?.code,
    ).toBe('payment_method_invalid');
    expect(
      (
        await addStock(
          [{ slots: [5], expires: days(90), email: 'acc-c@mail.test' }],
          4000,
        )
      ).status,
    ).toBe(200);
    const b = await member('p3-b@test.local', 0);
    const placeDirect = async () =>
      (
        await database.query<{ r: { order_id: string } }>(
          `select public.premium_place_direct($1, 'p3-b@test.local', $2, 1, $3, 'promptpay', null, '{"rules": [], "display": []}'::jsonb) as r`,
          [b.id, variantId, crypto.randomUUID()],
        )
      ).rows[0]!.r.order_id;
    const payDirect = async (orderId: string) => {
      const { rows: pay } = await database.query<{ id: string }>(
        `insert into public.payments (order_id, method, provider, status, amount_satang) values ($1, 'promptpay', 'omise', 'pending', 5000) returning id`,
        [orderId],
      );
      await database.query('select public.mark_order_paid($1, $2, 5000)', [
        orderId,
        pay[0]!.id,
      ]);
    };
    const direct1 = await placeDirect();
    // สร้างออเดอร์รอจ่ายไม่จองจอ → อีกคนซื้อจอสุดท้ายไปก่อนได้
    const { rows: reserved } = await database.query<{ n: string }>(
      'select count(*) as n from public.inventory where reserved_order_id = $1',
      [direct1],
    );
    expect(Number(reserved[0]!.n)).toBe(0);
    expect((await buy(a.token, 1)).status).toBe(201);
    await payDirect(direct1); // webhook: เงินเข้าแล้วแต่ของหมด
    const st = async (id: string) =>
      (
        await database.query<{ status: string }>(
          'select status from public.orders where id = $1',
          [id],
        )
      ).rows[0]!.status;
    expect(await st(direct1)).toBe('processing');
    expect((await delivery(b.token, direct1)).items[0]!.waiting).toBe(
      'paid_no_stock',
    );
    type Work = {
      waiting: { item_id: string; order_id: string; reason: string }[];
      problems: { kind: string }[];
    };
    let work = (await call('GET', '/admin/premium/worklist', adminToken)).body!
      .data as Work;
    expect(work.waiting).toEqual([
      expect.objectContaining({ order_id: direct1, reason: 'paid_no_stock' }),
    ]);
    expect(
      (
        await call(
          'POST',
          `/admin/premium/items/${work.waiting[0]!.item_id}/fulfil`,
          adminToken,
        )
      ).body?.error?.code,
    ).toBe('no_stock');
    // เติมของ → ส่งให้รายการที่รออยู่ทันที
    const refill = await addStock(
      [{ slots: [6], expires: days(90), email: 'acc-d@mail.test' }],
      4000,
    );
    expect((refill.body!.data as { fulfilled: number }).fulfilled).toBe(1);
    expect(await st(direct1)).toBe('delivered');
    const dd = await delivery(b.token, direct1);
    expect(dd.items[0]!.waiting).toBeNull();
    expect(dd.items[0]!.units[0]!.slot).toBe(6);
    // อีกออเดอร์ของไม่พอ → แอดมินคืนเป็นยอดเงิน
    const direct2 = await placeDirect().catch((e: Error) => e.message);
    expect(String(direct2)).toContain('out_of_stock'); // ตอนสร้างเห็นว่าหมด = ไม่ให้จ่าย
    await addStock(
      [{ slots: [7], expires: days(90), email: 'acc-e@mail.test' }],
      0,
    );
    const direct3 = await placeDirect();
    expect((await buy(a.token, 1)).status).toBe(201);
    await payDirect(direct3);
    work = (await call('GET', '/admin/premium/worklist', adminToken)).body!
      .data as Work;
    const w3 = work.waiting.find((w) => w.order_id === direct3)!;
    const refund = await call(
      'POST',
      `/admin/premium/items/${w3.item_id}/refund`,
      adminToken,
      { note: 'ของหมด' },
    );
    expect(refund.body!.data).toMatchObject({ refunded_satang: 5000 });
    expect(await balanceOf(b.id)).toBe(5000);
    expect(await st(direct3)).toBe('refunded');
    expect(
      (
        await call(
          'POST',
          `/admin/premium/items/${w3.item_id}/refund`,
          adminToken,
          {},
        )
      ).status,
    ).toBe(409); // คืนซ้ำไม่ได้

    // ---- 4) ผู้ให้บริการ (HTTP): ทดลอง = โค้ดตัวอย่าง · จริง = เซ็นคำขอ + เก็บแบบเข้ารหัส ----
    const conn = await call('POST', '/admin/premium/providers', adminToken, {
      name: 'ผู้ให้บริการทดสอบ',
      endpoint_url: 'https://provider.test/allocate',
      secret: 'prov-secret-1',
      test_mode: true,
    });
    expect(conn.status, JSON.stringify(conn.body)).toBe(201);
    const connId = (conn.body!.data as { id: string; has_secret: boolean }).id;
    expect(JSON.stringify(conn.body)).not.toContain('prov-secret-1');
    expect(
      (
        await call('POST', '/admin/premium/providers', adminToken, {
          name: 'x',
          endpoint_url: 'http://plain.test',
        })
      ).status,
    ).toBe(400);
    const { rows: pv } = await database.query<{ id: string }>(
      `insert into public.product_variants (product_id, code, name, sale_price_satang, duration_days) values ($1, 'dpcode', 'โค้ด 30 วัน', 4000, 30) returning id`,
      [productId],
    );
    const codeVariant = pv[0]!.id;
    expect(
      (
        await call(
          'PUT',
          `/admin/premium/variants/${codeVariant}/setup`,
          adminToken,
          {
            form_template_id: templateId,
            rule_set_ids: [],
            expiry_mode: 'from_paid',
            claim_days: null,
            provider_connector_id: connId,
          },
        )
      ).status,
    ).toBe(200);
    const pInfo = (
      (await call('GET', `/premium/products/${productId}`)).body!.data as {
        variant_id: string;
        available: number | null;
      }[]
    ).find((v) => v.variant_id === codeVariant)!;
    expect(pInfo.available).toBeNull(); // ไม่ใช้สต๊อกร้าน
    const c = await member('p3-c@test.local', 20000);
    const pBuy = await buy(c.token, 2, codeVariant);
    expect(pBuy.status, JSON.stringify(pBuy.body)).toBe(201);
    const pOrder = (pBuy.body!.data as { order_id: string }).order_id;
    expect(await st(pOrder)).toBe('delivered');
    const pd = await delivery(c.token, pOrder);
    expect(pd.items[0]!.units).toHaveLength(2);
    expect(pd.items[0]!.units[0]!.fields[0]).toMatchObject({
      kind: 'code',
      secret: true,
      value: expect.stringMatching(/^TEST-/),
    });

    // โหมดจริง: ปิดตัวเชื่อมไว้ก่อน → ซื้อได้ รอส่ง (ไม่หักเงินซ้ำ) → เปิดแล้วผู้ให้บริการตอบ
    await call('PUT', `/admin/premium/providers/${connId}`, adminToken, {
      name: 'ผู้ให้บริการทดสอบ',
      endpoint_url: 'https://provider.test/allocate',
      test_mode: false,
      active: false,
    });
    const pBuy2 = await buy(c.token, 1, codeVariant);
    const pOrder2 = (pBuy2.body!.data as { order_id: string }).order_id;
    expect(await st(pOrder2)).toBe('processing');
    expect((await delivery(c.token, pOrder2)).items[0]!.waiting).toBe(
      'provider_pending',
    );
    expect(await balanceOf(c.id)).toBe(8000);
    await database.query(
      'update public.provider_connectors set active = true where id = $1',
      [connId],
    );
    const { rows: pit } = await database.query<{ id: string }>(
      'select id from public.order_items where order_id = $1',
      [pOrder2],
    );
    let seen: { body: string; sig: string | null } | null = null;
    await allocateFromProvider(pit[0]!.id, {
      fetch: (async (_url: string, init: RequestInit) => {
        seen = {
          body: String(init.body),
          sig: new Headers(init.headers).get('X-Varinz-Signature'),
        };
        return new Response(
          JSON.stringify({
            items: [
              {
                fields: [
                  {
                    label: 'ลิงก์เชิญ',
                    value: 'https://invite.test/abc',
                    kind: 'invite_link',
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    expect(seen!.sig).toBe(signBody(seen!.body, 'prov-secret-1'));
    expect(JSON.parse(seen!.body)).toMatchObject({
      request_id: pit[0]!.id,
      quantity: 1,
    });
    expect(await st(pOrder2)).toBe('delivered');
    expect(
      (await delivery(c.token, pOrder2)).items[0]!.units[0]!.fields[0],
    ).toMatchObject({ value: 'https://invite.test/abc', secret: true });
    const { rows: plain } = await database.query<{ n: string }>(
      "select count(*) as n from public.inventory where secret_ciphertext like '%invite.test%'",
    );
    expect(Number(plain[0]!.n)).toBe(0); // เก็บแบบเข้ารหัส
    expect(
      (await call('DELETE', `/admin/premium/providers/${connId}`, adminToken))
        .status,
    ).toBe(409); // ผูกแพ็กเกจอยู่

    // ---- 5) แจ้งหมดอายุ: ครั้งเดียว · ต่ออายุแล้วแจ้งรอบใหม่ได้ ----
    await database.query(
      `update public.inventory set account_expires_at = now() + interval '2 days' where id = $1`,
      [unitB],
    );
    const rem1 = (await jobs['premium-reminders']()) as { reminded: number };
    expect(rem1.reminded).toBeGreaterThanOrEqual(1);
    expect(
      ((await jobs['premium-reminders']()) as { reminded: number }).reminded,
    ).toBe(0);
    const { rows: note } = await database.query<{ n: string }>(
      "select count(*) as n from public.notifications where user_id = $1 and type = 'renewal'",
      [a.id],
    );
    expect(Number(note[0]!.n)).toBe(1);
    const { rows: ob } = await database.query<{ n: string }>(
      "select count(*) as n from public.outbox where kind = 'unit_expiring' and ref_id = $1",
      [unitB],
    );
    expect(Number(ob[0]!.n)).toBe(1);

    // ---- 6) Telegram ผ่านคิว: ขายแล้ว / ของเหลือน้อย / เงินเข้าแต่ของไม่พอ · ไม่มีค่าความลับในข้อความ ----
    const { rows: tg } = await database.query<{ event: string; text: string }>(
      "select payload ->> 'event' as event, payload ->> 'text' as text from public.outbox where kind = 'telegram'",
    );
    expect(tg.map((t) => t.event)).toEqual(
      expect.arrayContaining(['order_paid', 'low_stock', 'paid_no_stock']),
    );
    expect(JSON.stringify(tg)).not.toContain('Disn3y-pw');
    expect(JSON.stringify(tg)).not.toContain('invite.test');

    // ---- 7) รายงานต้นทุน/กำไรตามรอบรับเข้า ----
    const report = (await call('GET', '/admin/premium/report', adminToken))
      .body!.data as {
      totals: {
        units: number;
        renewals: number;
        revenue_satang: number;
        refunded_satang: number;
      };
      receipts: {
        name: string;
        cost_satang: number;
        sold: number;
        revenue_satang: number;
        renew_revenue_satang: number;
        profit_satang: number;
        units: number;
      }[];
    };
    // รอบแรก: ทุน 200 บาท · ขาย 4 จอ (50 + 50 + 30 + 30) · ต่ออายุ 50 → กำไร 10 บาท
    const firstReceipt = report.receipts.find(
      (r) => r.name.startsWith('Disney+') && r.cost_satang === 20000,
    )!;
    expect(firstReceipt).toMatchObject({
      units: 4,
      sold: 4,
      revenue_satang: 16000,
      renew_revenue_satang: 5000,
      profit_satang: 1000,
    });
    expect(report.totals).toMatchObject({ renewals: 1, refunded_satang: 5000 });
    expect((await call('GET', '/admin/premium/report', rs.token)).status).toBe(
      403,
    );
    // ส่งรายงาน: ปิดอยู่ = ข้าม · เปิดแล้ว = ใส่คิว Telegram
    expect(await jobs['premium-report']()).toMatchObject({
      skipped: 'disabled',
    });
    await database.query(
      `update public.store_settings set value = value || '{"report_enabled": true, "report_emails": "owner@shop.test"}'::jsonb where key = 'premium_ops'`,
    );
    expect(await jobs['premium-report']()).toMatchObject({ emailed: false });
    const { rows: rep } = await database.query<{ n: string }>(
      "select count(*) as n from public.outbox where kind = 'telegram' and payload ->> 'event' = 'report'",
    );
    expect(Number(rep[0]!.n)).toBe(1);

    await database.exec(
      "update public.products set status = 'archived' where slug = 'disney-share'",
    );
    await database.query(
      `update public.store_settings set value = value || '{"enabled": false}'::jsonb where key = 'telegram'`,
    );
  });

  // แอปพรีเมียม: พร้อมส่ง/พรีออเดอร์ (migration 20270105002900_premium_preorder.sql)
  it('premium preorder: pay in full, wait in paid order, restock delivers first-come first-served, no queue jumping', async () => {
    const database = await localDb();
    const { rows: cat } = await database.query<{ id: string }>(
      "insert into public.categories (slug, name) values ('premium-pre', 'พรีเมียมพรีออเดอร์') returning id",
    );
    const { rows: prod } = await database.query<{ id: string }>(
      "insert into public.products (category_id, slug, name, status) values ($1, 'youtube-pre', 'YouTube จอหาร', 'active') returning id",
      [cat[0]!.id],
    );
    const productId = prod[0]!.id;
    const { rows: vr } = await database.query<{ id: string }>(
      `insert into public.product_variants (product_id, code, name, sale_price_satang, duration_days, sale_type, lead_days_min, lead_days_max)
       values ($1, 'yt30', 'จอหาร 30 วัน', 3000, 30, 'preorder', 1, 3) returning id`,
      [productId],
    );
    const variantId = vr[0]!.id;
    const tpl = await call('POST', '/admin/premium/templates', adminToken, {
      name: 'YouTube',
      fields: [
        { key: 'email', kind: 'email', label: 'อีเมล', required: true },
        { key: 'screen', kind: 'slot', label: 'จอ' },
      ],
    });
    const templateId = (tpl.body!.data as { id: string }).id;
    // หลังบ้านผูกแม่แบบกับแพ็กเกจพรีออเดอร์ได้แล้ว (เดิมบังคับส่งทันที)
    const setup = await call('PUT', `/admin/premium/variants/${variantId}/setup`, adminToken, {
      form_template_id: templateId,
      rule_set_ids: [],
      expiry_mode: 'from_paid',
      claim_days: 3,
    });
    expect(setup.status, JSON.stringify(setup.body)).toBe(200);

    const addStock = (slots: number[]) =>
      call('POST', '/admin/premium/stock', adminToken, {
        variant_id: variantId,
        receipt: { client_key: crypto.randomUUID(), source: 'ร้านส่ง', cost_satang: 1000 },
        forms: [{ client_key: crypto.randomUUID(), values: { email: `yt-${crypto.randomUUID().slice(0, 6)}@mail.test` }, slots }],
      });
    const member = async (email: string, balance: number) => {
      const { data } = await browser().auth.signUp({ email, password: 'premium-pass-123' });
      await database.query('update public.profiles set balance_satang = $2 where id = $1', [data.user!.id, balance]);
      return { token: data.session!.access_token, id: data.user!.id };
    };
    const balanceOf = async (id: string) =>
      Number((await database.query<{ b: string }>('select balance_satang as b from public.profiles where id = $1', [id])).rows[0]!.b);
    type Bought = { order_id: string; status: string; queue_position: number | null };
    const buy = (token: string, quantity: number) =>
      call('POST', '/premium/buy', token, { variant_id: variantId, quantity, inputs: {}, idempotency_key: crypto.randomUUID() });
    const unitsOf = async (orderId: string) =>
      Number(
        (
          await database.query<{ n: string }>(
            "select count(*) as n from public.inventory i join public.order_items it on it.id = i.delivered_order_item_id where it.order_id = $1 and i.status = 'delivered'",
            [orderId],
          )
        ).rows[0]!.n,
      );
    const statusOf = async (orderId: string) =>
      (await database.query<{ status: string }>('select status from public.orders where id = $1', [orderId])).rows[0]!.status;
    type Info = { sale_type: string; available: number; waiting: number; lead_days_min: number; lead_days_max: number };
    const info = async () => ((await call('GET', `/premium/products/${productId}`)).body!.data as Info[])[0]!;

    expect(await info()).toMatchObject({ sale_type: 'preorder', available: 0, waiting: 0, lead_days_min: 1, lead_days_max: 3 });

    // ---- ของหมด: สั่งได้ หักเงินเต็ม เข้าคิวตามลำดับ (A ขอ 2 จอ, B, C ขอคนละ 1) ----
    const a = await member('pre-a@test.local', 10000);
    const b = await member('pre-b@test.local', 10000);
    const c = await member('pre-c@test.local', 10000);
    const ra = await buy(a.token, 2);
    expect(ra.status, JSON.stringify(ra.body)).toBe(201);
    const oa = ra.body!.data as Bought;
    expect(oa).toMatchObject({ status: 'processing', queue_position: 1 });
    const ob = (await buy(b.token, 1)).body!.data as Bought;
    const oc = (await buy(c.token, 1)).body!.data as Bought;
    expect([ob.queue_position, oc.queue_position]).toEqual([2, 3]);
    expect([await balanceOf(a.id), await balanceOf(b.id), await balanceOf(c.id)]).toEqual([4000, 7000, 7000]);
    expect(await info()).toMatchObject({ waiting: 3 });

    // ---- เติม 1 จอ: หัวคิว (A) ต้องได้ครบ 2 จึงยังไม่ส่ง และ B/C แซงคิวไม่ได้ ----
    expect((await addStock([1])).status).toBe(200);
    expect([await unitsOf(oa.order_id), await unitsOf(ob.order_id), await unitsOf(oc.order_id)]).toEqual([0, 0, 0]);
    // มีของ 1 จอแต่มีคิวรอ → คนใหม่ต่อท้ายคิว ไม่หยิบของแซง
    const d = await member('pre-d@test.local', 10000);
    const od = (await buy(d.token, 1)).body!.data as Bought;
    expect(od).toMatchObject({ status: 'processing', queue_position: 4 });
    expect(await unitsOf(od.order_id)).toBe(0);

    // ---- เติมอีก 2 จอ (รวม 3): A ได้ 2 → B ได้ 1 · C, D ยังรอ (คิวขยับเป็น 1, 2) ----
    expect((await addStock([2, 3])).status).toBe(200);
    expect([await unitsOf(oa.order_id), await unitsOf(ob.order_id), await unitsOf(oc.order_id)]).toEqual([2, 1, 0]);
    expect([await statusOf(oa.order_id), await statusOf(ob.order_id)]).toEqual(['delivered', 'delivered']);
    const waitingItems = async (orderId: string) =>
      (
        (await call('GET', `/premium/orders/${orderId}/delivery`, orderId === oc.order_id ? c.token : d.token)).body!
          .data as { items: { waiting: string | null; queue_position: number | null }[] }
      ).items[0]!;
    expect(await waitingItems(oc.order_id)).toMatchObject({ waiting: 'paid_no_stock', queue_position: 1 });
    expect(await waitingItems(od.order_id)).toMatchObject({ waiting: 'paid_no_stock', queue_position: 2 });

    // ---- คืนเงินคิวของ C ได้ → D ขยับขึ้นเป็นคิวที่ 1 ----
    const { rows: cItem } = await database.query<{ id: string }>('select id from public.order_items where order_id = $1', [oc.order_id]);
    const refund = await call('POST', `/admin/premium/items/${cItem[0]!.id}/refund`, adminToken, { note: 'ลูกค้าขอยกเลิก' });
    expect(refund.status, JSON.stringify(refund.body)).toBe(200);
    expect(await balanceOf(c.id)).toBe(10000);
    expect(await waitingItems(od.order_id)).toMatchObject({ queue_position: 1 });
    expect((await addStock([4])).status).toBe(200);
    expect(await unitsOf(od.order_id)).toBe(1);
    expect(await info()).toMatchObject({ waiting: 0, available: 0 });

    // ---- ไม่มีคิวและมีของพอ → พรีออเดอร์ส่งทันทีเหมือนพร้อมส่ง ----
    expect((await addStock([5])).status).toBe(200);
    const now = (await buy(b.token, 1)).body!.data as Bought;
    expect(now).toMatchObject({ status: 'delivered', queue_position: null });

    // ---- ไม่มีจอไหนถูกส่งซ้ำ: เติม 5 จอ ส่งออก 5 จอ = จำนวนที่ส่งให้ A2 + B1 + D1 + B1 พอดี ----
    const { rows: sent } = await database.query<{ units: number; items: number }>(
      `select count(*) as units, count(distinct delivered_order_item_id) as items
         from public.inventory where variant_id = $1 and status = 'delivered'`,
      [variantId],
    );
    expect([Number(sent[0]!.units), Number(sent[0]!.items)]).toEqual([5, 4]);

    // ---- พร้อมส่ง: ของหมดแล้วซื้อไม่ได้ ไม่หักเงิน · แพ็กเกจพรีเมียมตั้งเป็นสั่งทำไม่ได้ ----
    await database.query("update public.product_variants set sale_type = 'instant' where id = $1", [variantId]);
    const before = await balanceOf(d.id);
    const soldOut = await buy(d.token, 1);
    expect(soldOut.status).toBe(409);
    expect(soldOut.body?.error?.code).toBe('out_of_stock');
    expect(await balanceOf(d.id)).toBe(before);
    await database.query("update public.product_variants set sale_type = 'made_to_order' where id = $1", [variantId]);
    expect((await buy(d.token, 1)).status).toBeGreaterThanOrEqual(400);
    expect(await balanceOf(d.id)).toBe(before);
    await database.query("update public.products set status = 'archived' where id = $1", [productId]);
  });


  // Telegram แจ้งคำขอใบกำกับภาษี + เติมเงิน (migration 20261224000000_telegram_tax_topup.sql)
  it('telegram: tax request and top-up alerts follow their switches and carry no personal data', async () => {
    const database = await localDb();
    const events = async (event: string) =>
      (
        await database.query<{ text: string }>(
          "select payload ->> 'text' as text from public.outbox where kind = 'telegram' and payload ->> 'event' = $1 order by id",
          [event],
        )
      ).rows.map((r) => r.text);
    const { rows: s } = await database.query<{ v: Record<string, unknown> }>(
      "select value as v from public.store_settings where key = 'telegram'",
    );
    expect(s[0]!.v).toMatchObject({ on_tax_request: true, on_topup: true });
    const { rows: u } = await database.query<{ id: string }>(
      'select id from public.profiles limit 1',
    );
    const userId = u[0]!.id;
    const beforeTax = (await events('tax_request')).length;
    const beforeTopup = (await events('topup')).length;

    // ปิด Telegram อยู่ → ไม่เข้าคิว
    await database.query(
      "insert into public.wallet_topups (user_id, amount_satang, storage_path) values ($1, 150000, 'tg-test/off.jpg')",
      [userId],
    );
    expect((await events('topup')).length).toBe(beforeTopup);

    await database.query(
      `update public.store_settings set value = value || '{"enabled": true, "chat_id": "-100123"}'::jsonb where key = 'telegram'`,
    );
    const { rows: t } = await database.query<{ id: string }>(
      "insert into public.wallet_topups (user_id, amount_satang, storage_path) values ($1, 150000, 'tg-test/on.jpg') returning id",
      [userId],
    );
    await database.query(
      "select public.wallet_apply($1, 150000, 'topup', $2)",
      [userId, t[0]!.id],
    );
    const topups = await events('topup');
    // รูปแบบใหม่แบบแชตร้าน (migration 20270107000000_telegram_alert_feed.sql)
    expect(topups.slice(beforeTopup).map((t) => t.split('\n')[0])).toEqual([
      '[สลิปรอตรวจ]',
      '[เติมเงิน]',
    ]);
    expect(topups.slice(beforeTopup).join('\n')).toContain('จำนวน: 1,500.00 บาท');

    const { rows: tr } = await database.query<{ id: string }>(
      `insert into public.tax_requests (user_id, topup_id, amount_satang, buyer_type, buyer_name, buyer_tax_id, buyer_address, email)
       values ($1, $2, 150000, 'company', 'บริษัท ทดสอบ จำกัด', '1234567890123', '99 ถนนทดสอบ เขตทดสอบ กรุงเทพ', 'tax@shop.test') returning id`,
      [userId, t[0]!.id],
    );
    await database.query(
      "update public.tax_requests set status = 'needs_changes' where id = $1",
      [tr[0]!.id],
    );
    await database.query(
      "update public.tax_requests set status = 'pending' where id = $1",
      [tr[0]!.id],
    );
    const tax = (await events('tax_request')).slice(beforeTax);
    expect(tax).toEqual([
      '🧾 คำขอใบกำกับภาษีใหม่ · ฿1,500.00 · นิติบุคคล',
      '🧾 ลูกค้าแก้คำขอใบกำกับภาษีแล้ว รอตรวจ · ฿1,500.00 · นิติบุคคล',
    ]);
    expect(tax.join(' ')).not.toMatch(/1234567890123|tax@shop|ถนนทดสอบ/);

    // ปิดสวิตช์รายเรื่อง → เรื่องนั้นไม่แจ้ง
    await database.query(
      `update public.store_settings set value = value || '{"on_topup": false}'::jsonb where key = 'telegram'`,
    );
    await database.query("select public.wallet_apply($1, 5000, 'topup')", [
      userId,
    ]);
    expect((await events('topup')).length).toBe(beforeTopup + 2);

    // คิว outbox รวมข้อความ Telegram ที่รอเป็นก้อนเดียว (กันโดน Telegram จำกัด ~20 ข้อความ/นาที)
    const { outboxHandlers, runOutbox } =
      await import('../../modules/premium/premium.outbox');
    const original = outboxHandlers.telegram!;
    const pendingIds = async () =>
      (
        await database.query<{ id: number }>(
          "select id from public.outbox where kind = 'telegram' and status = 'pending' and next_at <= now()",
        )
      ).rows.map((r) => r.id);
    try {
      // ส่งไม่ผ่าน → ทุกงานในก้อนกลับไปรอลองใหม่ (ไม่หาย)
      const before = await pendingIds();
      expect(before.length).toBeGreaterThanOrEqual(4);
      outboxHandlers.telegram = async () => {
        throw new Error('Telegram: Too Many Requests');
      };
      await runOutbox({ limit: 200 });
      const { rows: retry } = await database.query<{ n: string }>(
        "select count(*) as n from public.outbox where id = any($1) and status = 'pending' and attempts = 1 and last_error like 'Telegram:%'",
        [before],
      );
      expect(Number(retry[0]!.n)).toBe(before.length);

      // ส่งผ่าน → ส่งครั้งเดียว ได้ครบทุกข้อความ เรียงตามลำดับ
      await database.query(
        'update public.outbox set next_at = now() where id = any($1)',
        [before],
      );
      const sent: string[] = [];
      outboxHandlers.telegram = async (job) => {
        sent.push(String(job.payload?.text ?? ''));
      };
      await runOutbox({ limit: 200 });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/\[สลิปรอตรวจ\][\s\S]*\n\n\[เติมเงิน\]/);
      expect(sent[0]).toContain('🧾 ลูกค้าแก้คำขอใบกำกับภาษีแล้ว รอตรวจ');
      expect(await pendingIds()).toEqual([]);
    } finally {
      outboxHandlers.telegram = original;
    }

    await database.query(
      "update public.tax_requests set status = 'cancelled' where id = $1",
      [tr[0]!.id],
    );
    await database.query(
      `update public.store_settings set value = value || '{"enabled": false, "on_topup": true}'::jsonb where key = 'telegram'`,
    );
  });

  // อีเมลถึงลูกค้า: สถานะ + ส่งทดสอบ (admin/email-admin.service.ts) — เทสต์ไม่มี RESEND/SMTP = ยังไม่ตั้งค่า
  it('storage: usage counts uploads, a full site blocks shop images but not customer slips', async () => {
    const b = browser();
    const saved = process.env.SITE_STORAGE_LIMIT_MB;
    delete process.env.SITE_STORAGE_LIMIT_MB;
    try {
      const customer = (
        await b.auth.signUp({
          email: 'storage@test.local',
          password: 'storage-pass-1',
        })
      ).data.session!.access_token;
      expect((await call('GET', '/admin/storage', customer)).status).toBe(403);

      type Usage = {
        files: { part: string; count: number; bytes: number }[];
        database: { bytes: number; tables: { name: string; bytes: number }[] };
        total_bytes: number;
        limit_bytes: number | null;
        remaining_bytes: number | null;
        percent: number | null;
      };
      const usage = async () => {
        const r = await call('GET', '/admin/storage', adminToken);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        return r.body!.data as Usage;
      };
      const before = await usage();
      // ไม่ตั้งเพดาน = ไม่จำกัด แต่ยังเห็นยอดที่ใช้
      expect(before.limit_bytes).toBeNull();
      expect(before.percent).toBeNull();
      expect(before.database.bytes).toBeGreaterThan(0);
      expect(before.database.tables.length).toBeGreaterThan(0);
      expect(JSON.stringify(before)).not.toMatch(/key|secret|token|password/i);

      // อัปโหลดแบนเนอร์ 4 KB → ส่วน branding เพิ่มขึ้น
      const up = await call('POST', '/admin/uploads', adminToken, {
        kind: 'banner',
        content_type: 'image/webp',
      });
      expect(up.status, JSON.stringify(up.body)).toBe(201);
      const { path, token } = up.body!.data as { path: string; token: string };
      const bytes = new Uint8Array(4096);
      expect(
        (
          await b.storage
            .from('product-images')
            .uploadToSignedUrl(
              path,
              token,
              new Blob([bytes], { type: 'image/webp' }),
              { contentType: 'image/webp' },
            )
        ).error,
      ).toBeNull();
      const after = await usage();
      const part = (u: Usage) =>
        u.files.find((f) => f.part === 'branding')?.bytes ?? 0;
      expect(part(after) - part(before)).toBe(4096);

      // เพดานเล็กมาก (เต็มแน่นอน) → รูปร้าน 422 storage_full · สลิปลูกค้ายังอัปได้
      process.env.SITE_STORAGE_LIMIT_MB = '0.001';
      // เปิด Telegram ชั่วคราว → แจ้งพื้นที่เต็มวันละ 1 ครั้ง (เรียกซ้ำไม่แจ้งซ้ำ)
      const database = await localDb();
      await database.query(
        `update public.store_settings set value = value || '{"enabled": true, "chat_id": "-1001"}'::jsonb where key = 'telegram'`,
      );
      const full = await usage();
      await usage();
      const { rows: alerts } = await database.query<{ text: string }>(
        "select payload ->> 'text' as text from public.outbox where kind = 'telegram' and payload ->> 'event' = 'storage'",
      );
      await database.query(
        `update public.store_settings set value = value || '{"enabled": false}'::jsonb where key = 'telegram'`,
      );
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.text).toContain('พื้นที่เว็บเต็มแล้ว');
      expect(full.limit_bytes).toBe(1049);
      expect(full.remaining_bytes).toBe(0);
      expect(full.percent).toBe(100);
      const blocked = await call('POST', '/admin/uploads', adminToken, {
        kind: 'branding',
        content_type: 'image/webp',
      });
      expect(blocked.status).toBe(422);
      expect(blocked.body!.error).toMatchObject({ code: 'storage_full' });
      const products = (await call('GET', '/products?limit=1')).body!.data as {
        id: string;
      }[];
      expect(
        (
          await call(
            'POST',
            `/admin/products/${products[0]!.id}/images/upload`,
            adminToken,
            {
              content_type: 'image/webp',
            },
          )
        ).status,
      ).toBe(422);
      expect(
        (
          await call('POST', '/wallet/topups/upload', customer, {
            content_type: 'image/png',
          })
        ).status,
      ).toBe(201);
      // Dashboard แสดงงานค้าง "พื้นที่เต็ม"
      const work = (await call('GET', '/admin/worklist', adminToken)).body!
        .data as { key: string; title: string }[];
      expect(work.find((s) => s.key === 'storage')?.title).toBe(
        'พื้นที่เก็บข้อมูลเต็ม',
      );

      // เพดานใหญ่ → อัปโหลดได้อีก และไม่มีงานค้างเรื่องพื้นที่
      process.env.SITE_STORAGE_LIMIT_MB = '5000';
      expect(
        (
          await call('POST', '/admin/uploads', adminToken, {
            kind: 'branding',
            content_type: 'image/webp',
          })
        ).status,
      ).toBe(201);
      const ok = (await call('GET', '/admin/worklist', adminToken)).body!
        .data as { key: string }[];
      expect(ok.some((s) => s.key === 'storage')).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.SITE_STORAGE_LIMIT_MB;
      else process.env.SITE_STORAGE_LIMIT_MB = saved;
    }
  });

  it('retention: old reviewed slips lose their file, logs are trimmed, money records and tax-linked slips stay', async () => {
    const { existsSync } = await import('node:fs');
    const { jobs } = await import('../../jobs');
    const database = await localDb();
    const b = browser();
    const su = await b.auth.signUp({
      email: 'retention@test.local',
      password: 'retention-pass-1',
    });
    const token = su.data.session!.access_token;
    const userId = su.data.user!.id;
    expect((await call('GET', '/admin/retention', token)).status).toBe(403);
    expect((await call('POST', '/admin/retention/run', token)).status).toBe(
      403,
    );

    // สลิปเติมเงิน 4 ใบ (อัปโหลดไฟล์จริง)
    async function topup() {
      const up = await call('POST', '/wallet/topups/upload', token, {
        content_type: 'image/png',
      });
      const { path, token: t } = up.body!.data as {
        path: string;
        token: string;
      };
      const png = new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 7])], {
        type: 'image/png',
      });
      expect(
        (
          await b.storage
            .from('payment-slips')
            .uploadToSignedUrl(path, t, png, { contentType: 'image/png' })
        ).error,
      ).toBeNull();
      const r = await call('POST', '/wallet/topups', token, {
        amount_satang: 120000,
        storage_path: path,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      // ตั้งเป็นตรวจแล้วทันที (ลูกค้ามีรายการรอตรวจได้ไม่เกิน 3)
      const { rows } = await database.query<{ id: string }>(
        "update public.wallet_topups set status = 'approved' where storage_path = $1 returning id",
        [path],
      );
      return { id: rows[0]!.id, path };
    }
    const oldDone = await topup(); // ตรวจแล้ว + เก่า → ลบไฟล์
    const oldTax = await topup(); // ตรวจแล้ว + เก่า แต่ขอใบกำกับภาษี → เก็บ
    const oldPending = await topup(); // เก่าแต่ยังรอตรวจ → เก็บ
    const recent = await topup(); // ตรวจแล้วแต่ใหม่ → เก็บ
    const old = "now() - interval '400 days'";
    await database.query(
      `update public.wallet_topups set created_at = ${old} where id = any($1::uuid[])`,
      [[oldDone.id, oldTax.id, oldPending.id]],
    );
    await database.query(
      "update public.wallet_topups set status = 'pending' where id = $1",
      [oldPending.id],
    );
    await database.query(
      `insert into public.tax_requests (user_id, topup_id, amount_satang, buyer_type, buyer_name, buyer_tax_id, buyer_address, email)
       values ($1, $2, 120000, 'person', 'ทดสอบ เก็บสลิป', '1234567890121', '1 ถนนทดสอบ กรุงเทพฯ 10100', 'retention@test.local')`,
      [userId, oldTax.id],
    );
    // ประวัติเก่า + ใหม่
    await database.query(
      `insert into public.audit_logs (action, table_name, created_at) values ('old.test', 'retention_test', ${old}), ('new.test', 'retention_test', now())`,
    );
    await database.query(
      `insert into public.notifications (user_id, type, title, read_at, created_at) values
        ($1, 'system', 'อ่านแล้วเก่า', now(), ${old}), ($1, 'system', 'ยังไม่อ่านเก่า', null, ${old})`,
      [userId],
    );
    await database.query(
      `insert into public.mail_code_lookups (email, service, result, created_at) values ('x@shop.test', 'netflix', 'found', ${old})`,
    );

    // ดูยอดที่จะลบ (ยังไม่ลบ)
    const st = await call('GET', '/admin/retention', adminToken);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    const status = st.body!.data as {
      settings: { enabled: boolean; slip_days: number };
      pending: Record<string, number>;
      last: unknown;
    };
    expect(status.settings).toMatchObject({ enabled: true, slip_days: 180 });
    expect(status.pending).toMatchObject({
      slips: 1,
      notifications: 1,
      mail_code_lookups: 1,
    });
    expect(status.pending.audit_logs).toBeGreaterThanOrEqual(1);

    // ค่าตั้งต่ำกว่าขั้นต่ำ → 400 · ปิดลบอัตโนมัติ → งาน cron ข้าม
    expect(
      (
        await call('PUT', '/admin/settings/retention', adminToken, {
          enabled: true,
          slip_days: 5,
          audit_days: 365,
          log_days: 90,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call('PUT', '/admin/settings/retention', adminToken, {
          enabled: false,
          slip_days: 180,
          audit_days: 365,
          log_days: 90,
        })
      ).status,
    ).toBe(200);
    expect(await jobs.cleanup()).toEqual({ skipped: 'disabled' });
    expect(
      (
        await call('PUT', '/admin/settings/retention', adminToken, {
          enabled: true,
          slip_days: 180,
          audit_days: 365,
          log_days: 90,
        })
      ).status,
    ).toBe(200);

    const ran = await jobs.cleanup();
    expect(ran).toMatchObject({
      slips: 1,
      notifications: 1,
      mail_code_lookups: 1,
    });
    const files = async (path: string) =>
      Number(
        (
          await database.query<{ n: string }>(
            "select count(*) as n from storage.objects where bucket_id = 'payment-slips' and name = $1",
            [path],
          )
        ).rows[0]!.n,
      );
    const dataDir = process.env.LOCAL_DATA_DIR!;
    expect(await files(oldDone.path)).toBe(0);
    expect(
      existsSync(join(dataDir, 'storage', 'payment-slips', oldDone.path)),
    ).toBe(false);
    for (const t of [oldTax, oldPending, recent])
      expect(await files(t.path)).toBe(1);
    // แถวเติมเงินยังอยู่ (หลักฐานการเงิน) แค่ไฟล์ถูกลบ
    const { rows: kept } = await database.query<{
      status: string;
      file_deleted_at: string | null;
    }>(
      'select status, file_deleted_at from public.wallet_topups where id = $1',
      [oldDone.id],
    );
    expect(kept[0]!.status).toBe('approved');
    expect(kept[0]!.file_deleted_at).not.toBeNull();
    const url = await call('POST', '/admin/payments/slips/url', adminToken, {
      path: oldDone.path,
    });
    expect(url.status).toBe(404);
    expect(url.body!.error).toMatchObject({
      message: expect.stringContaining('ลบอัตโนมัติ'),
    });
    expect(
      (
        await call('POST', '/admin/payments/slips/url', adminToken, {
          path: recent.path,
        })
      ).status,
    ).toBe(200);
    // ประวัติ: ลบของเก่า เก็บของใหม่ และแจ้งเตือนที่ยังไม่อ่าน
    const { rows: logs } = await database.query<{ action: string }>(
      "select action from public.audit_logs where table_name = 'retention_test'",
    );
    expect(logs.map((l) => l.action)).toEqual(['new.test']);
    const { rows: notes } = await database.query<{ title: string }>(
      'select title from public.notifications where user_id = $1',
      [userId],
    );
    expect(notes.map((n) => n.title)).toEqual(['ยังไม่อ่านเก่า']);

    // รอบถัดไปไม่มีอะไรให้ลบ · หน้าเว็บเห็นผลครั้งล่าสุด
    expect(
      (await call('POST', '/admin/retention/run', adminToken)).body!.data,
    ).toMatchObject({ slips: 0, notifications: 0 });
    const after = (await call('GET', '/admin/retention', adminToken)).body!
      .data as {
      last: { counts: { slips: number } } | null;
      pending: { slips: number };
    };
    expect(after.pending.slips).toBe(0);
    expect(after.last?.counts.slips).toBe(0);
  });

  it('email settings: status hides secrets, test needs settings.manage and a valid address', async () => {
    const customer = (
      await browser().auth.signUp({
        email: 'mailtest@test.local',
        password: 'mail-pass-1',
      })
    ).data.session!.access_token;
    expect((await call('GET', '/admin/email', customer)).status).toBe(403);
    expect(
      (await call('POST', '/admin/email/test', customer, { to: 'a@b.test' }))
        .status,
    ).toBe(403);
    const status = await call('GET', '/admin/email', adminToken);
    expect(status.status).toBe(200);
    expect(status.body!.data).toEqual({ provider: null, from: null });
    expect(
      (await call('POST', '/admin/email/test', adminToken, { to: 'ไม่ใช่อีเมล' }))
        .status,
    ).toBe(400);
    const test = await call('POST', '/admin/email/test', adminToken, {
      to: 'owner@shop.test',
    });
    expect(test.status).toBe(422);
    expect(test.body!.error).toMatchObject({ code: 'email_not_configured' });
  });

  it('wePAY connection set in back office: encrypted, locked on save, unlock needs owner + phrase', async () => {
    const { clearWepayCredentialsCache } =
      await import('../../modules/game-topup/wepay.credentials');
    const { clearServerIpCache } =
      await import('../../modules/game-topup/game-topup.connection');
    const { handleWepayCallback } =
      await import('../../modules/game-topup/wepay.callback');
    const saved = { ...process.env };
    const keys = [
      'WEPAY_USERNAME',
      'WEPAY_PASSWORD',
      'WEPAY_CALLBACK_SECRET',
      'WEPAY_API_URL',
      'WEPAY_SERVER_IP',
      'SERVER_IP_ECHO_URL',
    ];
    // ไม่ใช้ env → ต้องมาจากหลังบ้าน
    for (const k of [
      'WEPAY_USERNAME',
      'WEPAY_PASSWORD',
      'WEPAY_CALLBACK_SECRET',
      'WEPAY_SERVER_IP',
    ])
      delete process.env[k];
    process.env.WEPAY_API_URL = 'https://wepay.test';
    process.env.SERVER_IP_ECHO_URL = 'https://wepay.test/ip';
    clearWepayCredentialsCache();
    clearServerIpCache();
    const resp_urls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith('https://wepay.test')) return realFetch(input, init);
      if (url.endsWith('/ip')) return Response.json({ ip: '203.0.113.7' });
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (
        form.get('username') !== 'myshop' ||
        form.get('password') !== 'S3cret-pass'
      )
        return Response.json({ code: '20003' });
      if (form.get('resp_url')) resp_urls.push(form.get('resp_url')!);
      return Response.json({
        code: '00000',
        ledger_balance: '50.00',
        available_balance: 50,
      });
    }) as typeof fetch;

    try {
      const db = await localDb();
      // ยังไม่ตั้ง
      let st = (await call('GET', '/admin/game-topup/connection', adminToken))
        .body!.data as Record<string, unknown>;
      expect(st).toMatchObject({
        source: 'none',
        configured: false,
        locked: false,
        can_edit: true,
        current_ip: '203.0.113.7',
      });

      // admin (ไม่ใช่ super_admin) ตั้งไม่ได้
      const su = await browser().auth.signUp({
        email: 'wepay-admin@test.local',
        password: 'wepay-admin-1234',
      });
      if (su.error) throw su.error;
      await db.query(
        "insert into public.user_roles (user_id, role_code) values ($1, 'admin')",
        [su.data.user!.id],
      );
      const adminOnly = su.data.session!.access_token;
      const input = {
        username: 'myshop',
        password: 'S3cret-pass',
        server_ip: '203.0.113.7',
      };
      expect(
        (await call('PUT', '/admin/game-topup/connection', adminOnly, input))
          .status,
      ).toBe(403);
      expect(
        (
          await call('PUT', '/admin/game-topup/connection', adminToken, {
            ...input,
            server_ip: 'abc',
          })
        ).status,
      ).toBe(400);

      // บันทึก → ล็อกทันที
      expect(
        (await call('PUT', '/admin/game-topup/connection', adminToken, input))
          .status,
      ).toBe(200);
      const res = await call('GET', '/admin/game-topup/connection', adminToken);
      expect(JSON.stringify(res.body)).not.toContain('S3cret-pass');
      st = res.body!.data as Record<string, unknown>;
      expect(st).toMatchObject({
        source: 'admin',
        configured: true,
        locked: true,
        server_ip: '203.0.113.7',
        ip_match: true,
      });
      expect(st.username).not.toBe('myshop');
      const {
        rows: [row],
      } = await db.query<{ password_enc: string }>(
        "select password_enc from public.provider_credentials where provider = 'wepay'",
      );
      expect(row!.password_enc).not.toContain('S3cret-pass');

      // ใช้งานได้จริง: ยอดเงิน + webhook ตรวจรหัสลับที่สุ่มไว้
      const test = (
        await call('POST', '/admin/game-topup/connection/test', adminToken, {})
      ).body!.data as { ok: boolean; balance_baht: number };
      expect(test).toMatchObject({ ok: true, balance_baht: 50 });
      const prov = (await call('GET', '/admin/game-topup/provider', adminToken))
        .body!.data as { configured: boolean; source: string };
      expect(prov).toMatchObject({ configured: true, source: 'admin' });
      const bad = await handleWepayCallback(
        new Request(
          'http://localhost:3001/api/webhooks/wepay?key=wrong-key-123456789',
          { method: 'POST', body: new URLSearchParams({ dest_ref: 'X' }) },
        ),
      );
      expect(await bad.text()).toBe('ERROR|ACCESS_DENIED');
      const { decryptSecret } =
        await import('../../shared/security/services/crypto.service');
      const {
        rows: [sec],
      } = await db.query<{ callback_secret_enc: string }>(
        "select callback_secret_enc from public.provider_credentials where provider = 'wepay'",
      );
      const key = decryptSecret(
        sec!.callback_secret_enc,
        process.env.INVENTORY_ENCRYPTION_KEY!,
      );
      expect(key.length).toBeGreaterThanOrEqual(32);
      const good = await handleWepayCallback(
        new Request(`http://localhost:3001/api/webhooks/wepay?key=${key}`, {
          method: 'POST',
          body: new URLSearchParams({ dest_ref: 'VZNOPE' }),
        }),
      );
      expect(await good.text()).not.toBe('ERROR|ACCESS_DENIED');

      // ล็อกอยู่ → แก้ไม่ได้ (ทั้ง API และฐานข้อมูล)
      expect(
        (await call('PUT', '/admin/game-topup/connection', adminToken, input))
          .status,
      ).toBe(409);
      await expect(
        db.query(
          "update public.provider_credentials set server_ip = '1.1.1.1' where provider = 'wepay'",
        ),
      ).rejects.toThrow(/provider_locked/);
      await expect(
        db.query(
          "update public.provider_credentials set locked = false, server_ip = '1.1.1.1' where provider = 'wepay'",
        ),
      ).rejects.toThrow(/provider_locked/);

      // ปลดล็อก: admin ไม่ได้ · พิมพ์ผิดไม่ได้ · super_admin + "ปลดล็อก" ได้
      expect(
        (
          await call('POST', '/admin/game-topup/connection/unlock', adminOnly, {
            confirm: 'ปลดล็อก',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(
            'POST',
            '/admin/game-topup/connection/unlock',
            adminToken,
            { confirm: 'unlock' },
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await call(
            'POST',
            '/admin/game-topup/connection/unlock',
            adminToken,
            { confirm: 'ปลดล็อก' },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          (await call('GET', '/admin/game-topup/connection', adminToken)).body!
            .data as { locked: boolean }
        ).locked,
      ).toBe(false);
      expect(
        (
          await call('PUT', '/admin/game-topup/connection', adminToken, {
            ...input,
            server_ip: '198.51.100.9',
          })
        ).status,
      ).toBe(200);
      st = (await call('GET', '/admin/game-topup/connection', adminToken)).body!
        .data as Record<string, unknown>;
      expect(st).toMatchObject({
        locked: true,
        server_ip: '198.51.100.9',
        ip_match: false,
      });

      const { registeredWepayIp } = await import('../../modules/game-topup/wepay.credentials');
      expect(await registeredWepayIp()).toBe('198.51.100.9');
      // audit log ไม่มีรหัสผ่าน/รหัสลับ
      const { rows: audits } = await db.query<{ t: string }>(
        "select coalesce(before::text,'') || coalesce(after::text,'') as t from public.audit_logs where table_name = 'provider_credentials'",
      );
      expect(audits.length).toBeGreaterThanOrEqual(3);
      for (const a of audits)
        expect(a.t).not.toMatch(/password_enc|callback_secret_enc|S3cret/);
      // แจ้งเตือน super_admin ตอนปลดล็อก
      const { rows: notes } = await db.query(
        "select 1 from public.notifications where title = 'การเชื่อมต่อ wePAY ถูกปลดล็อก'",
      );
      expect(notes.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = realFetch;
      for (const k of keys)
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      const db = await localDb();
      // ล้างแถวทดสอบ (ข้าม trigger ล็อกด้วยการลบ)
      await db.exec(
        "delete from public.provider_credentials where provider = 'wepay'",
      );
      clearWepayCredentialsCache();
      clearServerIpCache();
    }
  });

  it('mail codes: only the buyer of an account email gets its latest code, reset links never leak', async () => {
    const { setMailSourceForTest } =
      await import('../../modules/mail-codes/mail-inbox');
    const now = Date.now();
    const mails = [
      // เก่าเกิน 15 นาที → ไม่นับ
      {
        from: 'info@account.netflix.com',
        subject: 'Your sign-in code',
        text: 'Enter this code 1111',
        html: '',
        date: new Date(now - 20 * 60_000),
      },
      // อีเมลปลอม (โดเมนไม่ใช่ netflix)
      {
        from: 'info@netflix.com.evil.io',
        subject: 'Your sign-in code',
        text: 'code 9999',
        html: '',
        date: new Date(now - 30_000),
      },
      // ใหม่สุด: ลิงก์ยืนยันครัวเรือน + ลิงก์รีเซ็ตรหัสผ่าน
      {
        from: 'info@account.netflix.com',
        subject: 'Your temporary access code',
        text: '',
        html: '<a href="https://www.netflix.com/password?g=1">Reset</a><a href="https://www.netflix.com/account/travel/verify?nftoken=T1">Get code</a>',
        date: new Date(now - 60_000),
      },
      {
        from: 'info@account.netflix.com',
        subject: 'Netflix: Your sign-in code',
        text: 'Enter this code to sign in 4821',
        html: '',
        date: new Date(now - 120_000),
      },
    ];
    const asked: string[] = [];
    setMailSourceForTest(async (q) => {
      asked.push(q.email);
      return q.email === 'nf01@shop.test' ? mails : [];
    });
    const db = await localDb();
    try {
      // ---- ปิดอยู่ ----
      expect((await call('GET', '/mail-codes')).body!.data).toMatchObject({
        enabled: false,
        login_required: true,
      });
      const lookup = (token: string | undefined, body: unknown) =>
        call('POST', '/mail-codes/lookup', token, body);
      expect(
        (
          await lookup(undefined, {
            service: 'netflix',
            email: 'nf01@shop.test',
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await call('PUT', '/admin/settings/mail_codes', adminToken, {
            enabled: true,
            prime_video: false,
          })
        ).status,
      ).toBe(200);
      const cfg = (await call('GET', '/mail-codes')).body!.data as {
        services: { key: string }[];
      };
      expect(cfg.services.map((s) => s.key)).not.toContain('prime_video');
      expect(cfg.services.map((s) => s.key)).toContain('netflix');

      // ---- ลูกค้าซื้อบัญชี nf01@shop.test ----
      const su = await browser().auth.signUp({
        email: 'code-buyer@test.local',
        password: 'code-buyer-1234',
      });
      if (su.error) throw su.error;
      const token = su.data.session!.access_token;
      const categories = (await call('GET', '/categories')).body!.data as {
        id: string;
      }[];
      expect(
        (
          await call('POST', '/admin/products', adminToken, {
            category_id: categories[0]!.id,
            slug: 'test-netflix-share',
            name: 'Netflix แชร์',
            status: 'active',
            variants: [{ ...VARIANT, code: 'nf', delivery_mode: 'inventory' }],
          })
        ).status,
      ).toBe(201);
      const variantId = (
        (await call('GET', '/products/test-netflix-share')).body!.data as {
          variants: { id: string }[];
        }
      ).variants[0]!.id;
      await call('POST', '/admin/inventory', adminToken, {
        variant_id: variantId,
        rows: [
          { secret: 'อีเมล: nf01@shop.test รหัส: pass1' },
          { secret: 'อีเมล: nf02@shop.test รหัส: pass2' },
        ],
      });
      await db.query(
        'update public.profiles set balance_satang = 100000 where id = $1',
        [su.data.user!.id],
      );
      await call('POST', '/cart', token, {
        variant_id: variantId,
        quantity: 1,
      });
      const order = await call('POST', '/orders', token, {
        payment_method: 'wallet',
        email: 'code-buyer@test.local',
        accept_terms: true,
        idempotency_key: crypto.randomUUID(),
      });
      expect(order.status, JSON.stringify(order.body)).toBeLessThan(300);
      const { rows: mine } = await db.query<{ n: number }>(
        "select count(*)::int as n from public.inventory where status = 'delivered' and variant_id = $1",
        [variantId],
      );
      expect(mine[0]!.n).toBe(1);

      // ไม่เข้าสู่ระบบ → 401 · อีเมลที่ไม่ได้ซื้อ (หรือคล้ายกัน) → 403 ไม่ค้นกล่องอีเมลเลย
      expect(
        (
          await lookup(undefined, {
            service: 'netflix',
            email: 'nf01@shop.test',
          })
        ).status,
      ).toBe(401);
      // ระบบส่งมอบเลือกแถวไหนให้ก็ได้ → หาว่าลูกค้าได้บัญชีไหน
      const delivered =
        (await lookup(token, { service: 'netflix', email: 'nf01@shop.test' }))
          .status === 200
          ? 'nf01'
          : 'nf02';
      const other = delivered === 'nf01' ? 'nf02' : 'nf01';
      asked.length = 0;
      expect(
        (
          await lookup(token, {
            service: 'netflix',
            email: `${other}@shop.test`,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await lookup(token, {
            service: 'netflix',
            email: `x${delivered}@shop.test`,
          })
        ).status,
      ).toBe(403);
      expect(asked).toEqual([]);
      expect(
        (
          await lookup(token, {
            service: 'prime_video',
            email: `${delivered}@shop.test`,
          })
        ).status,
      ).toBe(422);

      // เจ้าของบัญชีจริง (ใช้ nf01 ผ่านทีมงานถ้าลูกค้าได้ nf02) → ได้ลิงก์ยืนยันล่าสุด ไม่ใช่ลิงก์รีเซ็ต
      const who = delivered === 'nf01' ? token : adminToken;
      const found = await lookup(who, {
        service: 'netflix',
        email: 'NF01@shop.test',
      });
      expect(found.status, JSON.stringify(found.body)).toBe(200);
      expect(found.body!.data).toMatchObject({
        found: true,
        link: 'https://www.netflix.com/account/travel/verify?nftoken=T1',
        code: null,
      });
      expect(JSON.stringify(found.body)).not.toContain('password');
      const none = await lookup(who, {
        service: 'disney_plus',
        email: 'nf01@shop.test',
      });
      expect(none.body!.data).toMatchObject({ found: false });

      // ---- ประวัติการค้น (ทีมงาน) ----
      const logs = (await call('GET', '/admin/mail-codes/lookups', adminToken))
        .body!.data as { result: string }[];
      expect(logs.map((l) => l.result)).toEqual(
        expect.arrayContaining(['found', 'not_found', 'denied']),
      );
      expect(
        (await call('GET', '/admin/mail-codes/lookups', token)).status,
      ).toBe(403);

      // ---- เปิดสาธารณะ + จำกัดโดเมน ----
      await call('PUT', '/admin/settings/mail_codes', adminToken, {
        enabled: true,
        public_access: true,
        email_domains: 'shop.test',
      });
      expect(
        (
          await lookup(undefined, {
            service: 'netflix',
            email: 'nf01@shop.test',
          })
        ).body!.data,
      ).toMatchObject({ found: true });
      expect(
        (
          await lookup(undefined, {
            service: 'netflix',
            email: 'someone@gmail.com',
          })
        ).status,
      ).toBe(403);

      // ---- กล่องอีเมล: บันทึกแล้วล็อก · ไม่คืนรหัสผ่าน ----
      const inbox = {
        host: 'imap.gmail.com',
        port: 993,
        secure: true,
        username: 'codes@shop.test',
        password: 'app-pass-xyz',
        mailbox: 'INBOX',
      };
      expect(
        (await call('PUT', '/admin/mail-codes/inbox', token, inbox)).status,
      ).toBe(403);
      expect(
        (await call('PUT', '/admin/mail-codes/inbox', adminToken, inbox))
          .status,
      ).toBe(200);
      const st = await call('GET', '/admin/mail-codes/inbox', adminToken);
      expect(st.body!.data).toMatchObject({
        configured: true,
        locked: true,
        host: 'imap.gmail.com',
      });
      expect(JSON.stringify(st.body)).not.toContain('app-pass-xyz');
      expect(
        (await call('PUT', '/admin/mail-codes/inbox', adminToken, inbox))
          .status,
      ).toBe(409);
      await expect(
        db.query("update public.mail_inbox set host = 'evil.io'"),
      ).rejects.toThrow(/mail_inbox_locked/);
      expect(
        (
          await call('POST', '/admin/mail-codes/inbox/unlock', adminToken, {
            confirm: 'no',
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call('POST', '/admin/mail-codes/inbox/unlock', adminToken, {
            confirm: 'ปลดล็อก',
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await call('PUT', '/admin/mail-codes/inbox', adminToken, {
            ...inbox,
            mailbox: '[Gmail]/All Mail',
          })
        ).status,
      ).toBe(200);
      const { rows: audits } = await db.query<{ t: string }>(
        "select coalesce(before::text,'') || coalesce(after::text,'') as t from public.audit_logs where table_name = 'mail_inbox'",
      );
      expect(audits.length).toBeGreaterThanOrEqual(3);
      for (const a of audits) expect(a.t).not.toMatch(/password_enc|app-pass/);
    } finally {
      setMailSourceForTest(null);
      await call('PUT', '/admin/settings/mail_codes', adminToken, {
        enabled: false,
        public_access: false,
        email_domains: '',
      });
      await db.exec(
        "delete from public.mail_inbox; update public.products set status = 'archived' where slug = 'test-netflix-share'",
      );
    }
  });

  it('a browser cannot reach the database or create upload links directly', async () => {
    const b = browser();
    const { error } = await b.from('profiles').select('*');
    expect(error).not.toBeNull();
    const signed = await b.storage
      .from('payment-slips')
      .createSignedUploadUrl('x/y.png');
    expect(signed.error).not.toBeNull();
  });

  it('VPS wePAY: แจ้งเตือนเมื่อขัดข้องและฟื้นตัว เก็บ IP ไว้เฉพาะหลังบ้าน', async () => {
    const { runMonitor } = await import('../../modules/admin/system-monitor');
    const telegram = await import('../../modules/admin/monitor-telegram');
    const http = await import('../../modules/game-topup/wepay.http');
    const checked_at = new Date().toISOString();
    const sample = { ms: 81, checked_at, current_ip: '203.0.113.7' };
    const probe = vi.spyOn(http, 'probeOutboundIp').mockResolvedValue(sample);
    const send = vi.spyOn(telegram, 'sendSystemTelegram').mockResolvedValue(true);
    vi.stubEnv('WEPAY_USERNAME', 'test-env');
    vi.stubEnv('WEPAY_SERVER_IP', '203.0.113.7');
    vi.stubEnv('WEPAY_PROXY_URL', 'https://test:private-test@proxy.invalid');
    try {
      const status = await call('GET', '/admin/system/status', adminToken);
      expect(status.body!.data).toMatchObject({
        wepay_proxy: { ...sample, level: 'ok', ip_match: true, server_ip: sample.current_ip },
      });
      expect(JSON.stringify(status.body)).not.toMatch(/private-test|proxy\.invalid/);
      probe.mockResolvedValue({ ...sample, current_ip: null });
      expect(await runMonitor()).toMatchObject({ level: 'fail', issues: ['wepay_proxy'], alerted: true });
      expect(await runMonitor()).toMatchObject({ alerted: false });
      const ready = await call('GET', '/health/ready');
      expect(ready.status).toBe(200);
      expect(JSON.stringify(ready.body)).not.toMatch(/wepay|203\.0\.113|private-test/);
      probe.mockResolvedValue(sample);
      expect(await runMonitor()).toMatchObject({ level: 'ok', alerted: true });
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0]?.[0]).toContain('พร็อกซี wePAY');
      expect(send.mock.calls[1]?.[0]).toContain('กลับมาทำงานแล้ว');
      expect(JSON.stringify(send.mock.calls)).not.toMatch(/203\.0\.113|private-test|proxy\.invalid/);
    } finally {
      probe.mockRestore();
      send.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('system monitor: /health/ready, admin status, stuck queue → alert state → recovered', async () => {
    const { runMonitor } = await import('../../modules/admin/system-monitor');
    const { outboxHandlers } = await import('../../modules/premium/premium.outbox');
    const ready = await call('GET', '/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body!.data).toMatchObject({ checks: { database: 'ok' } });

    // ไม่ใช่แอดมิน = ห้ามดูรายละเอียด
    expect((await call('GET', '/admin/system/status')).status).toBe(401);
    const status = await call('GET', '/admin/system/status', adminToken);
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    const data = status.body!.data as {
      runtime: { key: string }[];
      config: { key: string; level: string }[];
    };
    expect(data.runtime.map((c) => c.key)).toEqual(['database', 'queue']);
    // ฐานข้อมูลจำลอง = ยังไม่พร้อมเปิดขาย
    expect(data.config.find((c) => c.key === 'config_database')!.level).toBe(
      'warn',
    );

    const customer = browser();
    const signup = await customer.auth.signUp({ email: 'system-customer@test.local', password: 'customer-pass-1234' });
    expect(signup.error).toBeNull();
    const token = signup.data.session!.access_token;
    expect((await call('GET', '/admin/system/status', token)).status).toBe(403);

    // งานในคิวค้างเกิน 10 นาที → แจ้งผู้ดูแล แล้วประมวลผลผ่าน worker เดิม
    const database = await localDb();
    await database.query(
      `insert into public.outbox (kind, ref_id, status, next_at, payload)
       values ('telegram', gen_random_uuid(), 'pending', now() - interval '30 minutes', '{"text":"x"}')`,
    );
    const send = vi.spyOn(outboxHandlers, 'telegram').mockResolvedValue(undefined);
    try {
      expect(await runMonitor()).toMatchObject({ level: 'fail', issues: ['queue'], alerted: true, recovery_attempted: true });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
    }
    expect(await runMonitor()).toMatchObject({ level: 'ok', alerted: true }); // แจ้งกลับมาปกติ
    expect(await runMonitor()).toMatchObject({ level: 'ok', alerted: false });
    const notices = await call('GET', '/me/notifications', adminToken);
    expect(notices.body!.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'system_monitor', link: '/admin/system' }),
    ]));
    const customerNotices = await call('GET', '/me/notifications', token);
    expect(customerNotices.body!.data).toEqual([]);

    await database.query(`insert into public.notifications (user_id, type, title) values ($1, 'system_monitor', 'ทดสอบสิทธิ์')`, [signup.data.user!.id]);
    const direct = await database.transaction(async (tx) => {
      await tx.exec('grant usage on schema auth to authenticated; grant select on public.notifications, public.user_roles to authenticated');
      await tx.exec('set local role authenticated');
      await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [signup.data.user!.id]);
      const result = await tx.query("select id from public.notifications where type = 'system_monitor'");
      await tx.rollback();
      return result;
    });
    expect(direct.rows).toEqual([]);
    expect((await call('GET', '/me/notifications', token)).body!.data).toEqual([]);
  });
});

// ศูนย์คู่มือ: บทความจากหลังบ้าน (modules/help) · ฉบับร่างไม่หลุดไปหน้าร้าน · บทความแอดมินอ่านได้เฉพาะทีมงาน
describe('help articles', () => {
  it('publishes store-written guides by audience and validates blocks', async () => {
    const base = {
      audience: 'customer',
      topic: 'topup',
      title: 'เติมเงินผ่านพร้อมเพย์',
      summary: 'ทำตาม 3 ขั้น',
      keywords: ['พร้อมเพย์'],
      blocks: [
        { type: 'step', text: 'ไปที่หน้าเติมเงิน', href: '/topup', target: 'topup.amount' },
        { type: 'warning', text: 'โอนตามยอดที่ระบบแสดงเท่านั้น' },
      ],
    };
    const draft = await call('POST', '/admin/help/articles', adminToken, {
      ...base,
      slug: 'topup-promptpay',
    });
    expect(draft.status).toBe(201);
    const draftId = (draft.body!.data as { id: string }).id;

    // slug ซ้ำ · หัวข้อไม่ตรงกลุ่ม · ลิงก์ javascript: · ไม่มีเนื้อหา → ถูกปฏิเสธ
    expect(
      (await call('POST', '/admin/help/articles', adminToken, { ...base, slug: 'topup-promptpay' })).status,
    ).toBe(409);
    expect(
      (await call('POST', '/admin/help/articles', adminToken, { ...base, slug: 'x-topic', topic: 'sales' }))
        .status,
    ).toBe(400);
    expect(
      (
        await call('POST', '/admin/help/articles', adminToken, {
          ...base,
          slug: 'x-link',
          blocks: [{ type: 'step', text: 'กด', href: 'javascript:alert(1)' }],
        })
      ).status,
    ).toBe(400);
    expect(
      (await call('POST', '/admin/help/articles', adminToken, { ...base, slug: 'x-empty', blocks: [] })).status,
    ).toBe(400);

    // ฉบับร่างยังไม่แสดงหน้าร้าน
    const before = await call('GET', '/help/articles?audience=customer');
    expect((before.body!.data as { slug: string }[]).some((a) => a.slug === 'topup-promptpay')).toBe(false);

    const published = await call('PUT', `/admin/help/articles/${draftId}`, adminToken, {
      ...base,
      slug: 'topup-promptpay',
      status: 'published',
    });
    expect(published.status).toBe(200);
    const after = await call('GET', '/help/articles?audience=customer');
    expect((after.body!.data as { slug: string }[]).some((a) => a.slug === 'topup-promptpay')).toBe(true);

    // บทความแอดมิน: คนทั่วไป 401 · ลูกค้า 403 · ทีมงานอ่านได้
    await call('POST', '/admin/help/articles', adminToken, {
      ...base,
      slug: 'staff-only',
      audience: 'admin',
      topic: 'sales',
      status: 'published',
    });
    expect((await call('GET', '/help/articles?audience=admin')).status).toBe(401);
    const { data: member, error } = await browser().auth.signUp({
      email: 'help-reader@test.local',
      password: 'help-reader-pass-1234',
    });
    if (error) throw error;
    const memberToken = member.session!.access_token;
    expect((await call('GET', '/help/articles?audience=admin', memberToken)).status).toBe(403);
    expect((await call('POST', '/admin/help/articles', memberToken, { ...base, slug: 'nope' })).status).toBe(403);
    const staffList = await call('GET', '/help/articles?audience=admin', adminToken);
    expect((staffList.body!.data as { slug: string }[]).map((a) => a.slug)).toContain('staff-only');

    expect((await call('DELETE', `/admin/help/articles/${draftId}`, adminToken)).status).toBe(200);
    expect((await call('GET', `/admin/help/articles/${draftId}`, adminToken)).status).toBe(404);
    expect((await call('GET', '/admin/help/articles/not-a-uuid', adminToken)).status).toBe(404);
  });
});

describe('category tree', () => {
  it('moves, reorders, guards the tree and prices category discounts like checkout', async () => {
    const db = await localDb();
    type Cat = { id: string; slug: string; parent_id: string | null; product_count: number; children_count: number; effective_discount: number };
    const make = async (slug: string, parent_id: string | null = null) => {
      const res = await call('POST', '/admin/categories', adminToken, { name: slug, slug, parent_id });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return (res.body!.data as { id: string }).id;
    };
    const root = await make('tree-root');
    const mid = await make('tree-mid', root);
    const leaf = await make('tree-leaf', mid);
    const other = await make('tree-other');

    // ลึกเกิน 3 ชั้น · ย้ายวนเข้าใต้ตัวเอง · ย้ายหมวดที่มีลูกไปลึกเกิน → ถูกปฏิเสธ
    expect((await call('POST', '/admin/categories', adminToken, { name: 'x', slug: 'tree-x', parent_id: leaf })).body?.error?.code).toBe('category_too_deep');
    expect((await call('POST', `/admin/categories/${root}/move`, adminToken, { parent_id: leaf })).body?.error?.code).toBe('category_cycle');
    expect((await call('POST', `/admin/categories/${mid}/move`, adminToken, { parent_id: other })).status).toBe(200);
    // other → mid → leaf (สูง 3) ไปไว้ใต้ root = 4 ชั้น
    expect((await call('POST', `/admin/categories/${other}/move`, adminToken, { parent_id: root })).body?.error?.code).toBe('category_too_deep');
    expect((await call('POST', `/admin/categories/${mid}/move`, adminToken, { parent_id: root })).status).toBe(200);
    // ลูกค้าเรียกไม่ได้
    expect((await call('POST', `/admin/categories/${mid}/move`, undefined, { parent_id: null })).status).toBe(401);

    // สินค้าอยู่ได้เฉพาะหมวดปลายทาง · หมวดที่มีสินค้ารับหมวดย่อยไม่ได้
    const onParent = await call('POST', '/admin/products', adminToken, {
      category_id: mid, slug: 'tree-on-parent', name: 'ผิดที่', status: 'active', variants: [{ ...VARIANT, code: 't0' }],
    });
    expect(onParent.body?.error?.code).toBe('category_has_children');
    const product = await call('POST', '/admin/products', adminToken, {
      category_id: leaf, slug: 'tree-product', name: 'สินค้าในต้นไม้', status: 'active',
      variants: [{ ...VARIANT, code: 't1', sale_price_satang: 10000 }],
    });
    expect(product.status, JSON.stringify(product.body)).toBe(201);
    expect((await call('POST', `/admin/categories/${other}/move`, adminToken, { parent_id: leaf })).body?.error?.code).toBe('category_parent_has_products');

    // จำนวนสินค้ารวมหมวดย่อย + กรองสินค้าด้วยหมวดรวมได้
    const cats = (await call('GET', '/categories')).body!.data as Cat[];
    expect(cats.find((c) => c.id === root)).toMatchObject({ product_count: 1, children_count: 1 });
    const byRoot = (await call('GET', '/products?category=tree-root')).body!.data as { slug: string }[];
    expect(byRoot.map((p) => p.slug)).toContain('tree-product');

    // จัดลำดับได้ทีละกลุ่ม
    expect((await call('POST', '/admin/categories/reorder', adminToken, { ids: [other, root] })).status).toBe(200);
    expect((await call('POST', '/admin/categories/reorder', adminToken, { ids: [root, mid] })).body?.error?.code).toBe('category_mixed_groups');
    const sorted = (await db.query('select id, sort from public.categories where id = any($1) order by sort', [[root, other]])).rows;
    expect((sorted as { id: string }[]).map((r) => r.id)).toEqual([other, root]);

    // ส่วนลดหมวดแม่ 20% → หมวดย่อยรับต่อ · หน้าร้าน ตะกร้า และ place_order ได้ราคาเดียวกัน
    expect((await call('PUT', `/admin/categories/${root}/flags`, adminToken, { discount_percent: 20, featured: true })).status).toBe(200);
    expect((await call('PUT', `/admin/categories/${root}/flags`, adminToken, { discount_percent: 95 })).status).toBe(400);
    const tree = (await call('GET', '/categories')).body!.data as (Cat & { featured: boolean })[];
    expect(tree.find((c) => c.id === leaf)!.effective_discount).toBe(20);
    expect(tree.find((c) => c.id === root)!.featured).toBe(true);
    const detail = (await call('GET', '/products/tree-product')).body!.data as {
      variants: { id: string; sale_price_satang: number; original_price_satang: number; category_discount: number }[];
    };
    expect(detail.variants[0]).toMatchObject({ sale_price_satang: 8000, original_price_satang: 10000, category_discount: 20 });
    const variant = detail.variants[0]!.id;
    const order = (await db.query("select public.place_order(null, 'tree@test.local', $1::jsonb, 'bank_transfer') as id",
      [JSON.stringify([{ variant_id: variant, quantity: 2 }])])).rows[0] as { id: string };
    expect((await db.query('select subtotal_satang from public.orders where id = $1', [order.id])).rows[0]).toEqual({ subtotal_satang: 16000 });
    expect((await db.query('select unit_price_satang from public.order_items where order_id = $1', [order.id])).rows[0]).toEqual({ unit_price_satang: 8000 });

    // แอปพรีเมียม (มีแม่แบบ) และเติมเกม wePAY ไม่ได้ส่วนลดหมวด
    const productId = (await db.query('select product_id from public.product_variants where id = $1', [variant])).rows[0] as { product_id: string };
    const provider = (await db.query(
      "insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode, provider_sku) values ($1, 't-game', 'เติมเกม', 10000, 'provider', 'tree-sku') returning id",
      [productId.product_id],
    )).rows[0] as { id: string };
    expect((await db.query('select public.store_unit_price($1) as p', [provider.id])).rows[0]).toEqual({ p: 10000 });
    expect((await db.query('select public.store_unit_price($1) as p', [variant])).rows[0]).toEqual({ p: 8000 });

    // ซ่อนหมวดแม่ = ซ่อนหมวดย่อยด้วย
    await db.query('update public.categories set active = false where id = $1', [root]);
    const hidden = (await db.query('select active from public.categories where id = any($1)', [[mid, leaf]])).rows;
    expect(hidden).toEqual([{ active: false }, { active: false }]);
    await db.query('update public.categories set active = true where id = any($1)', [[root, mid, leaf]]);
  });
});

// Telegram ฟีดร้าน (migration 20270107000000_telegram_alert_feed.sql): ขายแล้วทุกชนิด · พรีออเดอร์ · ปัญหาหลังจ่าย · ล็อกอินทีมงาน · แก้หน้าเว็บ
describe('telegram alert feed', () => {
  it('queues one formatted alert per event and respects switches', async () => {
    const db = await localDb();
    const before = (await db.query<{ id: number }>("select coalesce(max(id), 0)::int as id from public.outbox")).rows[0]!.id;
    const feed = async (event: string) =>
      (await db.query<{ text: string }>(
        "select payload ->> 'text' as text from public.outbox where kind = 'telegram' and payload ->> 'event' = $1 and id > $2 order by id",
        [event, before],
      )).rows.map((r) => r.text);
    const { rows: [saved] } = await db.query<{ value: unknown }>("select value from public.store_settings where key = 'telegram'");
    const setTelegram = (patch: object) =>
      db.query("update public.store_settings set value = value || $1::jsonb where key = 'telegram'", [JSON.stringify(patch)]);

    const account = await browser().auth.signUp({ email: 'tg-feed@test.local', password: 'tg-feed-fixture' });
    const user = account.data.user!.id;
    await db.query("update public.profiles set display_name = 'ลูกค้าฟีด' where id = $1", [user]);
    const who = `ลูกค้าฟีด(${user.slice(0, 8)})`;

    // สร้างสินค้า + ออเดอร์ที่จ่ายแล้วในคำสั่งเดียว (trigger ทำงานตอน commit จึงเห็นรายการสินค้าครบ)
    const buy = async (kind: string, opts: { status?: string; preorder?: boolean; test?: boolean } = {}) => {
      const slug = `tg-feed-${kind}-${Math.random().toString(36).slice(2, 8)}`;
      const { rows } = await db.query<{ order_id: string; order_no: string }>(`with product as (
        insert into public.products (category_id, slug, name, kind, status)
          select id, $1, 'สินค้า ' || $2, $2::public.product_kind, 'draft' from public.categories limit 1 returning id
      ), variant as (
        insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode, sale_type)
          select id, 'v', '30 วัน', 36000, 'manual', $5::public.sale_type from product returning id
      ), purchase as (
        insert into public.orders (user_id, email, subtotal_satang, amount_satang, payment_method, status, paid_at, is_test)
          values ($3, 'tg-feed@test.local', 36000, 36000, 'wallet', $4::public.order_status, now(), $6) returning id, order_no
      ), item as (
        insert into public.order_items (order_id, variant_id, unit_price_satang, delivery_mode_snapshot, delivery_note)
          select purchase.id, variant.id, 36000, 'manual', $7 from purchase cross join variant returning id
      ) select purchase.id as order_id, purchase.order_no from purchase, item`,
        [slug, kind, user, opts.status ?? 'processing', opts.preorder ? 'preorder' : 'instant', opts.test ?? false,
         opts.preorder ? 'paid_no_stock' : null]);
      return rows[0]!;
    };

    try {
      // ปิด Telegram อยู่ → ไม่เข้าคิว
      await setTelegram({ enabled: false });
      await buy('game');
      expect(await feed('order_game')).toEqual([]);

      await setTelegram({ enabled: true, chat_id: '-100123' });
      const game = await buy('game');
      const [gameText] = await feed('order_game');
      expect(gameText).toBe([
        '[เติมเกม]', `ออเดอร์: ${game.order_no}`, `ชื่อผู้ใช้: ${who}`, 'สินค้า: สินค้า game · 30 วัน',
        'จำนวน: 1', 'ราคา: 360.00 บาท', 'ชำระด้วย: ยอดเงินในเว็บ', 'สถานะ: กำลังดำเนินการ',
      ].join('\n'));
      expect(gameText).not.toContain('tg-feed@test.local');

      // สถานะเปลี่ยนต่อ = ไม่แจ้ง "ขายแล้ว" ซ้ำ · คืนเงินหลังจ่าย = แจ้งปัญหา
      await db.query("update public.orders set status = 'delivered' where id = $1", [game.order_id]);
      expect((await feed('order_game')).length).toBe(1);
      await db.query("update public.orders set status = 'refunded' where id = $1", [game.order_id]);
      expect((await feed('order_issue'))[0]).toMatch(/^\[คืนเงินแล้ว\]\nออเดอร์: /);

      // ออเดอร์ทดสอบไม่แจ้ง · ฟอนต์แยกสวิตช์ · ปิดสวิตช์ = เงียบ
      await buy('font', { test: true });
      expect(await feed('order_font')).toEqual([]);
      await buy('font', { status: 'delivered' });
      expect((await feed('order_font'))[0]).toContain('[ซื้อฟอนต์]');
      expect((await feed('order_font'))[0]).toContain('สถานะ: ส่งมอบแล้ว');
      await setTelegram({ on_order_font: false });
      await buy('font');
      expect((await feed('order_font')).length).toBe(1);

      // พรีออเดอร์: จ่ายแล้วรอของ → ของเข้าในรอบถัดไป = แจ้งส่งของแล้ว
      const pre = await buy('app', { preorder: true });
      expect((await feed('preorder'))[0]).toContain('[พรีออเดอร์ใหม่]');
      expect((await feed('preorder'))[0]).toContain('สถานะ: รอของเข้า');
      // จำลองงาน retention ลบแถวคิวที่ส่งแล้ว (key กันซ้ำหาย) → ของเข้าทีหลังต้องไม่แจ้ง "ขายแล้ว" ซ้ำ
      await db.query("delete from public.outbox where kind = 'telegram' and payload ->> 'event' = 'preorder' and id > $1", [before]);
      await db.query("update public.orders set status = 'delivered' where id = $1", [pre.order_id]);
      const preFeed = await feed('preorder');
      expect(preFeed).toHaveLength(1);
      expect(preFeed[0]).toMatch(/^\[พรีออเดอร์ส่งของแล้ว\]/);
      expect((await feed('order_paid')).filter((t) => t.includes(pre.order_no))).toEqual([]);

      // เติมเงินด้วยสลิป → รูปแบบเดียวกับแชต (ชื่อผู้ใช้ ช่องทาง รหัสอ้างอิง)
      const { rows: [slip] } = await db.query<{ id: string }>(
        "insert into public.wallet_topups (user_id, amount_satang, storage_path) values ($1, 36000, 'tg-feed/slip.jpg') returning id", [user]);
      await db.query("select public.wallet_apply($1, 36000, 'topup', $2)", [user, slip!.id]);
      const topups = await feed('topup');
      expect(topups.slice(-2)).toEqual([
        `[สลิปรอตรวจ]\nชื่อผู้ใช้: ${who}\nจำนวน: 360.00 บาท\nตรวจที่: หลังบ้าน → เติมเงิน`,
        `[เติมเงิน]\nชื่อผู้ใช้: ${who}\nจำนวน: 360.00 บาท\nช่องทางการเติมเงิน: QRSlip (เช็คสลิปธนาคาร)\nรหัสอ้างอิง: ${slip!.id}`,
      ]);

      // ล็อกอิน: ลูกค้าไม่แจ้ง · ทีมงานแจ้ง
      await db.query('update auth.users set last_sign_in_at = now() + interval \'1 second\' where id = $1', [user]);
      expect(await feed('staff_login')).toEqual([]);
      await db.query("insert into public.user_roles (user_id, role_code) values ($1, 'staff') on conflict do nothing", [user]);
      await db.query('update auth.users set last_sign_in_at = now() + interval \'2 second\' where id = $1', [user]);
      const [login] = await feed('staff_login');
      expect(login).toContain('[Login]');
      expect(login).toContain(`มีแอดมินหรือพนักงานเข้าสู่ระบบ: ${who}`);

      // ทีมงานแก้หน้าเว็บผ่าน API: แจ้งครั้งเดียวต่อคน/หมวด/10 นาที · ไม่ส่งค่าที่แก้ · ไม่แจ้งค่าตั้ง Telegram เอง
      // (audit_logs จาก service role ไม่มี actor → ไม่แจ้งจากฐานข้อมูล ← migration 20270107000100)
      await db.query("delete from public.outbox where kind = 'telegram' and payload ->> 'event' = 'site_change'"); // แถวจากเทสต์ก่อนในช่วง 10 นาทีเดียวกัน
      await db.query(
        "insert into public.audit_logs (actor_id, action, table_name, record_id, after) values ($1, 'update', 'products', 'p1', '{}'::jsonb)", [user]);
      expect(await feed('site_change')).toEqual([]);
      const { data: adminLogin } = await browser().auth.signInWithPassword({ email: 'admin@test.local', password: 'admin-pass-1234' });
      const admin = adminLogin.session!.access_token;
      const store = (await call('GET', '/admin/settings/store', admin)).body!.data;
      expect((await call('PUT', '/admin/settings/store', admin, store)).status).toBe(200);
      expect((await call('PUT', '/admin/settings/store', admin, store)).status).toBe(200);
      const tg = (await call('GET', '/admin/settings/telegram', admin)).body!.data;
      expect((await call('PUT', '/admin/settings/telegram', admin, tg)).status).toBe(200);
      const changes = await feed('site_change');
      expect(changes.length).toBe(1);
      expect(changes[0]).toMatch(/^\[อัปเดตเว็บ\]\nโดย: .+\(.{8}\)\nแก้ไขตั้งค่าร้าน: store\n/);

      // ทีมงานปรับยอดเงิน (wallet/topup-alerts.ts): บอกชื่อ จำนวน ยอดคงเหลือ คนทำ · ไม่ส่งหมายเหตุ · แจ้งทุกครั้ง
      const setBalance = (expected: number, set: number, credit = false) =>
        call('POST', `/admin/customers/${user}/balance`, admin, { expected_satang: expected, set_satang: set, credit, note: 'โน้ตลับ' });
      const count = (await feed('topup')).length;
      expect((await setBalance(36000, 186000)).status).toBe(200);
      expect((await setBalance(186000, 187000, true)).status).toBe(200);
      expect((await setBalance(187000, 180000)).status).toBe(200);
      expect((await setBalance(1, 5000)).status).toBe(409); // ยอดชนกัน = ไม่เปลี่ยน ไม่แจ้ง
      const adjusted = (await feed('topup')).slice(count);
      expect(adjusted).toHaveLength(3);
      expect(adjusted[0]).toMatch(/^\[เพิ่มเงิน\]\nชื่อผู้ใช้: .+\nจำนวน: 1,500\.00 บาท\nยอดคงเหลือ: 1,860\.00 บาท\nโดยทีมงาน: .+\(.{8}\)$/);
      expect(adjusted[0]).toContain(who);
      expect(adjusted[1]).toMatch(/^\[คืนเครดิต\][^]+จำนวน: 10\.00 บาท/);
      expect(adjusted[2]).toMatch(/^\[หักเงิน\][^]+จำนวน: 70\.00 บาท/);
      expect(adjusted.join()).not.toContain('โน้ตลับ');
      expect(await feed('site_change')).toHaveLength(1); // ไม่แจ้งซ้ำแบบ [อัปเดตเว็บ]

      // ส่งทันที: เฉพาะเรื่องเงินที่เพิ่งเกิด · ของค้างเก่าและเรื่องอื่นไม่ถูกส่ง · เรียกซ้ำไม่ส่งซ้ำ
      const sent: string[] = [];
      const original = outboxHandlers.telegram!;
      outboxHandlers.telegram = async (job) => { sent.push(String(job.payload?.text)); };
      try {
        await db.query("update public.outbox set created_at = now() - interval '1 hour' where kind = 'telegram' and payload ->> 'event' = 'topup' and payload ->> 'text' not like '[เพิ่มเงิน]%' and payload ->> 'text' not like '[หักเงิน]%'");
        await sendTopupAlerts();
        await sendTopupAlerts();
      } finally {
        outboxHandlers.telegram = original;
      }
      expect(sent.map((t) => t.split('\n')[0])).toEqual(['[เพิ่มเงิน]', '[หักเงิน]']);

      // ปิดสวิตช์เติมเงิน = ไม่แจ้ง แต่ยังปรับยอดได้
      await setTelegram({ on_topup: false });
      expect((await setBalance(180000, 0)).status).toBe(200);
      expect((await feed('topup')).length).toBe(count + 3);
    } finally {
      await db.query("update public.store_settings set value = $1::jsonb where key = 'telegram'", [JSON.stringify(saved!.value)]);
      await db.query("delete from public.outbox where kind = 'telegram' and id > $1", [before]);
      await db.query("delete from public.user_roles where user_id = $1", [user]);
    }
  });
});
