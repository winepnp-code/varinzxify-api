import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Actor, Permission } from '../../common/guards/actor.guard';
import { adminService } from '../../modules/admin/admin.service';
import { useMemoryDb } from './local-database';

const actor = (...permissions: Permission[]): Actor => ({
  userId: crypto.randomUUID(),
  email: null,
  roles: ['admin'],
  permissions: new Set(permissions),
  mfaRequired: false,
});
const admin = actor('reports.read', 'reports.financial', 'customers.read');

describe('รายงาน Dashboard', () => {
  let database: Awaited<ReturnType<typeof useMemoryDb>>;

  beforeAll(async () => {
    vi.stubEnv('SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    database = await useMemoryDb();
  }, 60_000);

  afterAll(async () => {
    await database?.close();
    vi.unstubAllEnvs();
  });

  it('แยกสิทธิ์อ่านรายงาน การเงิน และรายชื่อออกจากกัน', async () => {
    await expect(adminService.dashboardSummary(null)).rejects.toThrow();
    const reader = actor('reports.read', 'customers.read');
    expect((await adminService.dashboardSummary(reader)).money).toBeNull();
    for (const limited of [
      reader,
      actor('reports.read', 'reports.financial'),
      actor('reports.financial', 'customers.read'),
    ]) {
      await expect(adminService.balanceHolders(limited, {})).rejects.toThrow();
    }
    const grants = await database.query(`select
      has_function_privilege('anon','public.admin_dashboard_summary()','execute') as anon,
      has_function_privilege('authenticated','public.admin_dashboard_summary()','execute') as member`);
    expect(grants.rows).toEqual([{ anon: false, member: false }]);
  });

  it('นับสินค้าไม่ซ้ำและรวมเฉพาะสต็อกที่พร้อมขาย', async () => {
    const before = await adminService.dashboardSummary(admin);
    await database.exec(`
      insert into public.products(category_id, slug, name, status)
        select id, 'report-fixture', 'สินค้าทดสอบ', 'active' from public.categories limit 1;
      insert into public.product_variants(product_id, code, name, sale_price_satang, delivery_mode, stock_counter, active)
        select id, code, code, 100, mode::public.delivery_mode, units, enabled
        from public.products cross join (values
          ('codes','inventory',null,true), ('finite','manual',5,true),
          ('unlimited','manual',null,true), ('disabled','manual',10,false)
        ) v(code, mode, units, enabled) where slug = 'report-fixture';
      insert into public.inventory(variant_id, secret_ciphertext, status)
        select v.id, 'fixture', s.state::public.inventory_status
        from public.product_variants v join public.products p on p.id = v.product_id
        cross join (values ('available'), ('reserved')) s(state)
        where p.slug = 'report-fixture' and v.code = 'codes';
    `);
    expect(await adminService.dashboardSummary(admin)).toMatchObject({
      products: before.products + 1,
      in_stock: before.in_stock + 6,
    });
    await database.exec(
      "update public.products set status = 'archived' where slug = 'report-fixture'",
    );
    expect(await adminService.dashboardSummary(admin)).toMatchObject({
      products: before.products,
      in_stock: before.in_stock,
    });
  });

  it('นับเงินสุทธิตามเวลาไทย รวมเกินพันรายการและแบ่งหน้าตามยอดคงเหลือจริง', async () => {
    const before = await adminService.dashboardSummary(admin);
    const { rows } = await database.query<{ id: string }>(
      "insert into auth.users(email) values ('a@report.local'),('b@report.local'),('c@report.local') returning id",
    );
    const first = rows[0]!.id;
    const second = rows[1]!.id;
    await database.query(
      'update public.profiles set balance_satang = 31509 where id = $1',
      [first],
    );
    await database.query(
      'update public.profiles set balance_satang = 83200 where id = $1',
      [second],
    );
    await database.query(
      `with dates as (
      select date_trunc('day', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok' as midnight
    )
    insert into public.wallet_transactions (user_id, delta_satang, balance_after, reason, created_at)
      select $1::uuid, 1, n, 'topup', midnight from dates, generate_series(1,1001) n
      union all select $1, 200, 1201, 'topup', midnight - interval '1 second' from dates
      union all select $1, 500, 500, 'topup', now() - interval '1 year'
      union all select $1, 4500, 5701, 'adjust', now()
      union all select $1, 3500, 9201, 'refund', now()
      union all select $1, -200, 9001, 'purchase', now()`,
      [first],
    );

    const report = await adminService.dashboardSummary(admin);
    const day = new Date(report.report_day);
    expect(report.members).toBe(before.members + 3);
    expect(report.money).toEqual({
      holders: 2,
      balance_satang: before.money!.balance_satang + 114709,
      today_satang: before.money!.today_satang + 1001,
      week_satang:
        before.money!.week_satang + (day.getUTCDay() === 1 ? 1001 : 1201),
      month_satang:
        before.money!.month_satang + (day.getUTCDate() === 1 ? 1001 : 1201),
      total_satang: before.money!.total_satang + 1701,
    });
    const page = await adminService.balanceHolders(admin, { pageSize: 1 });
    expect(page.meta.total).toBe(2);
    expect(page.items[0]).toMatchObject({ id: second, balance_satang: 83200 });
    expect(page.items[0]).not.toHaveProperty('email');
    const next = await adminService.balanceHolders(admin, {
      pageSize: 1,
      page: 2,
    });
    expect(next.items[0]).toMatchObject({ id: first, balance_satang: 31509 });
  });
});
