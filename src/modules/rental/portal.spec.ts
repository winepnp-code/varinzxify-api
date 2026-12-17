import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { it, expect, vi } from 'vitest';
import { useMemoryDb } from '../../database/local/local-database';
import { resetSchemaCache } from '../../database/local/postgrest';
import { createAdminClient } from '../../database/supabase-admin';
import { createRouter } from '../../common/router/router';
import { rentalController } from './rental.controller';
import { rentalNotice } from './billing';

it('ทดสอบศูนย์เช่าตั้งแต่ยืนยันตัวตน จองชื่อ จนถึงกู้บิลจากสำเนาแยก', async () => {
  const email = 'pilot@example.test',
    password = randomUUID();
  for (const [k, v] of Object.entries({
    LOCAL_ADMIN_EMAIL: email,
    LOCAL_ADMIN_PASSWORD: password,
    SUPABASE_URL: '',
    NEXT_PUBLIC_SUPABASE_URL: '',
    API_URL: 'https://example.test',
    REDIS_URL: '',
    RENTAL_FFP_MODE: 'sandbox',
    RENTAL_FFP_TOKEN: 'test',
    RENTAL_FFP_QUERY_KEY: 'test',
    RENTAL_TENANT: '',
  }))
    vi.stubEnv(k, v);
  const db = await useMemoryDb();
  try {
    await db.exec(readFileSync('rental/control.sql', 'utf8'));
    await db.exec(
      "update rental_plans set enabled=true,monthly_satang=9900 where code='starter';insert into rental_worker(seen_at) values(now())",
    );
    resetSchemaCache(db);
    const login = await createAdminClient().auth.signInWithPassword({
      email,
      password,
    });
    const session = login.data.session;
    expect(session).toBeTruthy();
    const dispatch = createRouter(rentalController);
    const call = async (path: string, body?: unknown) =>
      dispatch(
        new Request('http://localhost/api/v1/' + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + session!.access_token },
          body: body ? JSON.stringify(body) : undefined,
        }),
        path.split('/'),
      );
    vi.stubEnv('RENTAL_CONTROL', 'false');
    expect((await call('rental')).status).toBe(404);
    vi.stubEnv('RENTAL_CONTROL', 'true');
    expect((await call('rental/manage')).status).toBe(403);
    const order = {
      action: 'order',
      input: {
        request: randomUUID(),
        slug: 'pilot-local',
        plan: 'starter',
        branding: {
          name: 'ร้านนำร่อง',
          logo: null,
          theme: 'classic',
          color: '#773355',
          channels: ['shop'],
        },
      },
    };
    const response = await call('rental', order);
    expect(response.status).toBe(200);
    const overview = await (await call('rental')).json();
    expect(overview.data.stores).toHaveLength(1);
    expect(overview.data.bills[0].amount_satang).toBe(9900);
    expect(overview.data.stores[0]).not.toHaveProperty('checkpoint');
    const bill = overview.data.bills[0].id;
    let status = 'G';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (
          String(url) === 'https://api-test.feelfreepay.com/ffp/gateway/qrcode'
        )
          return new Response(
            new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
          );
        if (
          String(url) !== 'https://api-test.feelfreepay.com/v1/check_status_txn'
        )
          throw new Error('unexpected provider');
        const { referenceNo } = JSON.parse(String(init.body));
        return Response.json({
          resultCode: '00',
          txn: {
            status,
            referenceNo,
            ffpReferenceNo: 'pilot-ffp',
            paymentType: 'Q',
            currencyCode: '764',
            merchantDefined1: bill,
            amount: '99.00',
          },
        });
      }),
    );
    const qrResponse = await call('rental', { action: 'qr', input: bill });
    expect(qrResponse.status).toBe(200);
    const referenceNo = (await qrResponse.json()).data.reference;
    const notice = {
      referenceNo,
      ffpReferenceNo: 'pilot-ffp',
      amount: '99.00',
      resultCode: '00',
    };
    expect(await rentalNotice(notice, true)).toMatchObject({
      resultCode: '00',
    });
    await rentalNotice(notice, false);
    expect((await db.query('select status from rental_stores')).rows).toEqual([
      { status: 'reserved' },
    ]);
    status = 'S';
    await rentalNotice(notice, false);
    await rentalNotice(notice, false);
    expect((await db.query('select status from rental_stores')).rows).toEqual([
      { status: 'provisioning' },
    ]);
    expect((await db.query('select action from rental_events')).rows).toEqual([
      { action: 'payment.start' },
    ]);
    vi.unstubAllGlobals();
    const restored = await PGlite.create({
      loadDataDir: await db.dumpDataDir(),
      extensions: { pgcrypto },
    });
    try {
      const invoice = await restored.query(
        'select amount_satang from rental_bills where id=$1',
        [overview.data.bills[0].id],
      );
      expect(invoice.rows).toEqual([{ amount_satang: 9900 }]);
    } finally {
      await restored.close();
    }
  } finally {
    await db.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
}, 30000);
