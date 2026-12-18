import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Actor } from '../../common/guards/actor.guard';
import { useMemoryDb } from '../../database/local/local-database';

import { modelRequest, salesSummary, storeRequest } from './secretary-reports';
import { secretaryService } from './secretary-service';

const actor: Actor = {
  userId: 'b49e68e1-6de7-4a4d-9a09-fb6618cbe452',
  email: null,
  roles: ['admin'],
  permissions: new Set([
    'reports.read',
    'reports.financial',
    'orders.manage',
    'inventory.manage',
    'settings.manage',
  ]),
  aal: 'aal2',
  mfaRequired: false,
};

const ask = (message: string, who = actor) =>
  secretaryService.chat(
    who,
    { message, allowAi: true, previous: ['VZX261215ABCDEF'] },
    true,
  );

describe('รายงานในแชตเลขา', () => {
  let database: Awaited<ReturnType<typeof useMemoryDb>>;
  beforeAll(async () => {
    vi.stubEnv('SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('REDIS_URL', '');
    vi.stubEnv('LOCAL_ADMIN_EMAIL', '');
    database = await useMemoryDb();
    await database.exec(`
      insert into auth.users(id, email) values ('${actor.userId}', 'report-admin@test.local');
      insert into public.orders(order_no, email, subtotal_satang, amount_satang, cost_satang,
                                 payment_method, status, paid_at, is_test) values
      ('VZX261215ABCDEF','private@test.local', 2500,2500,3000,'wallet','processing','2026-12-15 00:01+07',false),
      ('VZX261215ABCDE0','private@test.local', 1100,1100, 100,'wallet','delivered','2026-12-14 23:59+07',false),
      ('VZX261215ABCDE1','private@test.local', 5000,5000, 100,'wallet','refunded','2026-12-15 00:02+07',false),
      ('VZX261215ABCDE2','private@test.local', 9900,9900, 100,'wallet','processing','2026-12-15 00:03+07',true),
      ('VZX261215ABCDE3','private@test.local', 9900,9900, 100,'wallet','pending',null,false);
      with product as (
        insert into public.products(category_id,slug,name,status)
        select id, 'secretary-stock-test', 'สินค้าตัวอย่าง', 'active' from public.categories limit 1 returning id
      )
      insert into public.product_variants(product_id,code,name,sale_price_satang,delivery_mode,stock_counter)
      select id, 'test', 'แบบรายเดือน', 2500, 'manual', 0 from product;
    `);
  }, 30_000);

  afterAll(async () => {
    await database?.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('แยกคำถามไทยและรับเฉพาะชื่อรายงานที่กำหนดจากโมเดล', () => {
    expect(storeRequest('สรุปยอดขาย 7 วัน เช็กออเดอร์และสต็อก')).toMatchObject({
      sales: 'week',
      orders: true,
      stock: true,
    });
    expect(storeRequest('เมื่อวานขายได้เท่าไร')).toMatchObject({
      sales: 'yesterday',
    });
    expect(storeRequest('ยอดขายเดือนนี้')).toMatchObject({ sales: 'month' });
    expect(storeRequest('สต๊อกใกล้หมด')).toMatchObject({ stock: true });
    expect(modelRequest('REPORT:month')).toEqual({ sales: 'month' });
    expect(modelRequest('REPORT:confirm')).toBeNull();
    expect(modelRequest('REPORT:orders /admin')).toBeNull();
  });

  it('แสดงเฉพาะสถานะและคิวจริง ไม่อ่านอีเมลหรือแสดงออเดอร์ทดสอบ', async () => {
    const report = await ask('สรุปร้าน');
    expect(report).toMatchObject({
      mode: 'work',
      links: ['orders', 'stock'],
      financial: 'today',
    });
    expect(report.answer).toContain('กำลังดำเนินการ 1 ออเดอร์');
    expect(report.answer).toContain('รอชำระเงิน 1 ออเดอร์');
    expect(report.answer).toContain('สินค้าตัวอย่าง · แบบรายเดือน · หมด');
    expect(report.answer).not.toMatch(/private@|VZX261215ABCDE2|2500/);
    expect((await ask('เช็ก vzx261215abcdef')).answer).toBe(
      'VZX261215ABCDEF · กำลังดำเนินการ',
    );
    expect((await ask('VZX261215ABCDE2')).answer).toContain('ไม่พบ');
  });

  it('จำกัดสิทธิ์รายเมนู ตรวจการยืนยัน และบังคับ 2FA ก่อนอ่านยอดเงิน', async () => {
    const limited: Actor = {
      ...actor,
      permissions: new Set(['orders.manage']),
    };
    const report = await ask('สรุปร้าน', limited);
    expect(report).toMatchObject({ links: ['orders'], financial: undefined });
    expect(report.answer).not.toContain('สินค้าตัวอย่าง');
    await expect(ask('สรุปร้าน', { ...actor, roles: [] })).rejects.toMatchObject({
      status: 403,
    });
    const read = secretaryService.financialPreview;
    await expect(read(limited, { confirmed: true })).rejects.toMatchObject({
      status: 403,
    });
    await expect(read(actor, { confirmed: false })).rejects.toThrow();
    await expect(
      read(actor, { confirmed: true, period: 'year' }),
    ).rejects.toThrow();
    // แอดมินไม่ต้องยืนยัน 2FA (บังคับเฉพาะ super admin)
    await expect(
      read({ ...actor, aal: 'aal1' }, { confirmed: true }),
    ).resolves.toMatchObject({ sales: expect.any(Number) });
    await expect(read(actor, { confirmed: true })).resolves.toMatchObject({
      sales: expect.any(Number),
    });
  });

  it('นับยอดขายตามวันไทยเป็นสตางค์ ตัดรายการคืนเงินและทดสอบ รองรับขาดทุน', async () => {
    const now = Date.parse('2026-12-14T17:04:00Z');
    expect(await salesSummary(actor, 'today', now)).toMatchObject({
      from: '2026-12-15',
      to: '2026-12-15',
      sales: 2500,
      profit: -500,
      orders: 1,
    });
    expect(await salesSummary(actor, 'yesterday', now)).toMatchObject({
      sales: 1100,
      orders: 1,
    });
    expect(await salesSummary(actor, 'week', now)).toMatchObject({
      from: '2026-12-09',
      sales: 3600,
      orders: 2,
    });
    expect(await salesSummary(actor, 'month', now)).toMatchObject({
      from: '2026-12-01',
      profit: 500,
    });
  });

  it('รายงานตรงไม่กินโควตา โมเดลเห็นเฉพาะคำถามปัจจุบันและเปิดยอดเงินเองไม่ได้', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-only');
    vi.stubEnv('GEMINI_MODEL', 'test-model');
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({
          candidates: [{ content: { parts: [{ text: 'REPORT:all' }] } }],
        }),
      );
    vi.stubGlobal('fetch', fetch);
    await secretaryService.update(actor, {
      name: 'เลขาทดสอบ',
      provider: 'gemini',
      paid_confirmed: true,
      user_daily_limit: 1,
      customer_ai: false,
      customer_enabled: true,
    });
    await ask('VZX261215ABCDEF');
    await ask('ยอดขายวันนี้');
    expect(fetch).not.toHaveBeenCalled();
    expect(await ask('สถานการณ์ร้านเป็นอย่างไร')).toMatchObject({
      mode: 'work',
      routedByAi: true,
      remaining: 0,
      financial: 'today',
    });
    const body = String(fetch.mock.calls[0]?.[1]?.body);
    expect(body).toContain('สถานการณ์ร้านเป็นอย่างไร');
    expect(body).not.toMatch(/VZX261215|private@|สินค้าตัวอย่าง|2500/);
    expect(await ask('ช่วยแนะนำหน่อย')).toMatchObject({ quota: 'user' });
    expect(await ask('เช็กสต็อก')).toMatchObject({
      mode: 'work',
      links: ['stock'],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
