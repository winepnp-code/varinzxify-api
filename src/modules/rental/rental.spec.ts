import { validTxn } from './billing';
import { assertPlatformOwner } from './rental.controller';
import { checkTenantRoute } from './tenant';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, afterAll, it, expect } from 'vitest';

const pg = new PGlite();
const a = randomUUID(),
  b = randomUUID();
async function row(q: string, args: unknown[] = []) {
  type FixtureRow = Record<
    'id' | 'ref' | 'slug' | 'lease_until' | 'status' | 'action',
    string
  > & { n: number; paid: boolean; ok: boolean; info: unknown };
  return (await pg.query<FixtureRow>(q, args)).rows[0]!;
}
beforeAll(async () => {
  await pg.exec(
    'create role anon; create role authenticated; create role service_role bypassrls; create schema auth; create table auth.users(id uuid primary key);',
  );
  await pg.exec(readFileSync('rental/control.sql', 'utf8'));
  await pg.query('insert into auth.users values ($1),($2)', [a, b]);
  await pg.exec(
    "update rental_plans set enabled=true,monthly_satang=9900 where code='starter'",
  );
}, 30000);
afterAll(() => pg.close());

async function order(
  owner: string,
  slug: string | null,
  request = randomUUID(),
) {
  return (
    await row("select rental_order($1,$2,$3,'starter','{}',$4) as id", [
      owner,
      request,
      slug,
      slug ? null : 9900,
    ])
  ).id;
}
let counter = 700000000000000;
async function qr(owner: string, bill: string) {
  return (
    await row('select rental_qr($1,$2,$3) as ref', [
      owner,
      bill,
      String(++counter),
    ])
  ).ref;
}
async function settle(bill: string, ref: string | null, amount = 9900) {
  return (
    await row('select rental_settle($1,$2,$3,$4) as paid', [
      bill,
      ref,
      ref ? 'ffp' + ref : null,
      amount,
    ])
  ).paid;
}
it('แยกร้านและบิล ป้องกันชื่อซ้ำ ไม่ยืนยันเงินซ้ำหรือผิดยอด', async () => {
  const request = randomUUID(),
    bill = await order(a, 'shop-one', request);
  expect(await order(a, 'shop-one', request)).toBe(bill);
  await expect(order(b, 'shop-one')).rejects.toThrow();
  expect(await qr(b, bill)).toBeNull();
  const ref = await qr(a, bill);
  expect(await qr(a, bill)).toBe(ref);
  expect(await settle(bill, ref, 9800)).toBe(false);
  expect(await settle(bill, ref)).toBe(true);
  expect(await settle(bill, ref)).toBe(false);
  const bill2 = await order(b, 'shop-two');
  expect(await settle(bill2, await qr(b, bill2))).toBe(true);
  const one = await row('select id,slug,lease_until::text from rental_claim()');
  const two = await row('select id,slug,lease_until::text from rental_claim()');
  expect(one.id).not.toBe(two.id);
  expect(await row('select * from rental_claim()')).toBeUndefined();
  for (const s of [one, two]) {
    expect(
      (await row('select rental_ready($1,$2) as ok', [s.id, s.lease_until])).ok,
    ).toBe(true);
    expect(
      (await row('select rental_ready($1,$2) as ok', [s.id, s.lease_until])).ok,
    ).toBe(false);
  }
});
it('แจ้งก่อน 7 และ 3 วัน ครบกำหนด งดขายหลังผ่อนผัน ต่ออายุเมื่อชำระ', async () => {
  const start = await order(b, 'late-shop');
  await settle(start, await qr(b, start));
  await pg.exec(
    "update rental_stores set status='active',paid_until=now()+interval '6 days' where slug='late-shop'; select rental_cycle(); select rental_cycle()",
  );
  const id = (
    await row(
      "select i.id from rental_bills i join rental_stores s on i.store_id=s.id where slug='late-shop' and kind='renew'",
    )
  ).id;
  for (const [days, status] of [
    [2, 'active'],
    [-1, 'grace'],
    [-4, 'suspended'],
  ] as const) {
    await pg.exec(
      "begin; update rental_stores set paid_until=now()+interval '" +
        days +
        " days' where slug='late-shop'; update rental_bills set due_at=now()+interval '" +
        days +
        " days' where id='" +
        id +
        "'; select rental_cycle(); commit",
    );
    expect(
      (await row("select status from rental_stores where slug='late-shop'"))
        .status,
    ).toBe(status);
  }
  expect(
    (
      await row(
        'select count(*)::int as n from rental_notices where bill_id=$1',
        [id],
      )
    ).n,
  ).toBe(3);
  expect(await settle(id, await qr(b, id))).toBe(true);
  expect(
    (
      await row(
        "select status from rental_stores where slug='late-shop' and paid_until>now()+interval '27 days'",
      )
    ).status,
  ).toBe('active');
});
it('หักเฉพาะเครดิตเจ้าของที่ยินยอมครั้งเดียว และไม่หักซ้อนกับ QR ที่ยังใช้ได้', async () => {
  const credit = await order(a, null);
  const ref = await qr(a, credit);
  expect(await settle(credit, ref)).toBe(true);
  expect(await settle(credit, ref)).toBe(false);
  await pg.exec(
    "update rental_stores set paid_until=now()-interval '1 hour' where slug in ('shop-one','shop-two'); select rental_cycle()",
  );
  const id = (
    await row(
      "select id from rental_bills where owner_id=$1 and kind='renew'",
      [a],
    )
  ).id;
  expect(await settle(id, null)).toBe(false);
  await qr(a, id);
  await pg.exec(
    'update rental_stores set auto_renew=true; select rental_cycle()',
  );
  expect(
    (
      await row(
        'select balance_satang::int as n from rental_accounts where owner_id=$1',
        [a],
      )
    ).n,
  ).toBe(9900);
  await pg.exec(
    "update rental_payments set created_at=now()-interval '40 minutes'; select rental_cycle(); select rental_cycle()",
  );
  expect(
    (
      await row(
        'select balance_satang::int as n from rental_accounts where owner_id=$1',
        [a],
      )
    ).n,
  ).toBe(0);
  expect(
    (await row("select status from rental_stores where slug='shop-two'"))
      .status,
  ).toBe('grace');
});
it('ปล่อยชื่อที่หมดเวลาจอง แยกเงินมาช้าให้ตรวจสอบ', async () => {
  const bill = await order(a, 'expired-shop'),
    ref = await qr(a, bill);
  await pg.query(
    "update rental_bills set created_at=now()-interval '31 minutes' where id=$1",
    [bill],
  );
  await pg.exec('select rental_cycle()');
  expect(await settle(bill, ref)).toBe(false);
  expect(await order(b, 'expired-shop')).toBeTruthy();
  expect(
    (
      await row(
        "select action from rental_events where action='payment.review'",
      )
    ).action,
  ).toBe('payment.review');
});
it('ปฏิเสธคำสั่งใหม่แต่ให้ดูและเคลมคำสั่งเก่าได้', async () => {
  const expired = async () => ({
    features: [],
    valid_until: '2020-01-01',
    storage_mb: 500,
    ai_daily: 0,
  });
  for (const path of [
    '/orders',
    '/game-topup/orders',
    '/premium/buy',
    '/line-stickers/orders',
    '/wallet/topups/online',
    '/memberships',
  ])
    await expect(checkTenantRoute('POST', path, expired)).rejects.toThrow();
  await checkTenantRoute('GET', '/orders/:id', expired);
  await checkTenantRoute('POST', '/premium/units/:id/claim', expired);
  await expect(
    checkTenantRoute('GET', '/admin/reports', expired),
  ).rejects.toThrow();
});
it('สิทธิ์เจ้าของแพลตฟอร์มต้องมีทั้งเลขบัญชีและ 2FA', () => {
  const actor = {
    userId: a,
    roles: ['super_admin' as const],
    permissions: new Set<never>(),
    email: null,
    mfaRequired: false,
  };
  const original = process.env.RENTAL_PLATFORM_OWNER_ID;
  try {
    process.env.RENTAL_PLATFORM_OWNER_ID = a;
    expect(() => assertPlatformOwner(actor)).toThrow();
    expect(() =>
      assertPlatformOwner({ ...actor, userId: b, aal: 'aal2' }),
    ).toThrow();
    assertPlatformOwner({ ...actor, aal: 'aal2' });
  } finally {
    if (original) process.env.RENTAL_PLATFORM_OWNER_ID = original;
    else delete process.env.RENTAL_PLATFORM_OWNER_ID;
  }
});
it('ตรวจเลขบิล สกุลเงิน จำนวน และประเภท QR จากผลตรวจผู้ให้บริการ', () => {
  const tx = {
    referenceNo: '7',
    ffpReferenceNo: 'abc',
    paymentType: 'Q',
    amount: '99.00',
    merchantDefined1: a,
    status: 'S',
    currencyCode: 764,
  };
  expect(validTxn(tx, '7', a, 9900)).toBe(true);
  for (const change of [
    { referenceNo: 'x' },
    { merchantDefined1: b },
    { currencyCode: 840 },
    { amount: '9.9' },
    { paymentType: 'C' },
  ])
    expect(validTxn({ ...tx, ...change }, '7', a, 9900)).toBe(false);
});
it('เจ้าของร้านยกเลิกการช่วยเหลือได้ทุกเมื่อ บันทึกทุกครั้งที่อ่าน', async () => {
  const s = (await row("select id from rental_stores where slug='shop-one'"))
    .id;
  const access = async (owner: string, action: string) =>
    (await row('select rental_access($1,$2,$3) as info', [owner, s, action]))
      .info;
  expect(await access(b, 'support.allow')).toBeNull();
  expect(await access(b, 'support.read')).toBeNull();
  await access(a, 'support.allow');
  expect(await access(b, 'support.read')).toHaveProperty('health');
  await access(a, 'support.stop');
  expect(await access(b, 'support.read')).toBeNull();
  expect(
    (
      await row(
        "select count(*)::int as n from rental_events where action='support.read'",
      )
    ).n,
  ).toBe(1);
});
it('สรุปรายได้ไม่นับบิลเติมเครดิตเป็นค่าเช่า ตรวจสิทธิ์ตารางและ RPC', async () => {
  const r = await row(
    "select (rental_revenue()=(select sum(amount_satang) from rental_bills where kind<>'credit' and state='paid' and paid_at>=date_trunc('month',now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok')) as ok",
  );
  expect(r.ok).toBe(true);
  await pg.exec('set role authenticated');
  try {
    await expect(pg.query('select * from rental_stores')).rejects.toThrow();
    await expect(pg.query('select rental_cycle()')).rejects.toThrow();
  } finally {
    await pg.exec('reset role');
  }
});
it('บังคับโควตาพนักงานกับการซื้อที่ฐานร้าน และอ่านออเดอร์เดิมหลังหมดอายุ', async () => {
  await pg.exec(
    "create table user_roles(user_id uuid,role_code text); create table orders(id int); create table order_items(variant_id int); create table product_variants(id int,product_id int);create table products(id int,kind text);insert into product_variants values (1,1);insert into products values(1,'game');",
  );
  await pg.exec(readFileSync('rental/tenant.sql', 'utf8'));
  await pg.exec(
    "insert into rental_policy values(true,gen_random_uuid(),now()+interval '1 day','{}',500,1,0);insert into user_roles values(gen_random_uuid(),'staff');insert into orders values(1)",
  );
  await expect(
    pg.exec("insert into user_roles values(gen_random_uuid(),'admin')"),
  ).rejects.toThrow('staff_quota');
  await expect(
    pg.exec("insert into user_roles values(gen_random_uuid(),'reseller')"),
  ).rejects.toThrow('feature_disabled');
  await expect(pg.exec('insert into order_items values(1)')).rejects.toThrow(
    'feature_disabled',
  );
  await pg.exec("update rental_policy set valid_until=now()-interval '1 day'");
  await expect(pg.exec('insert into orders values(2)')).rejects.toThrow(
    'orders_paused',
  );
  expect((await row('select count(*)::int as n from orders')).n).toBe(1);
});
