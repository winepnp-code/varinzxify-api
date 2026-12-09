import { describe, expect, it } from 'vitest';

import { errors } from '../http/http';

import { createRouter, routes } from './router';

const r = routes('/things');
r.get(
  '',
  async () => ({
    items: [{ id: 1 }],
    meta: { page: 1, pageSize: 1, total: 1, totalPages: 1 },
  }),
  { paged: true },
);
r.get('/:id', async (c) => ({ id: c.param('id'), q: c.query.q ?? null }));
r.get('/:id/meta', async () => 'meta');
r.post('', async (c) => c.body(), { status: 201 });
r.delete('/:id', async () => undefined, { status: 204 });
r.get('/fail/forbidden', async () => {
  throw errors.forbidden();
});
r.get(
  '/csv/file',
  async () => new Response('a,b', { headers: { 'Content-Type': 'text/csv' } }),
);
r.get('/limited/x', async (c) => ({ ip: c.ip }), { rate: 'write' });

const dispatch = createRouter(r.list);
const call = (method: string, path: string, init: RequestInit = {}) =>
  dispatch(
    new Request(`http://api.test/api/v1${path}`, { method, ...init }),
    path.split('?')[0]!.split('/').filter(Boolean),
  );

describe('api router', () => {
  it('wraps results in { data } and decodes params and query', async () => {
    const res = await call('GET', '/things/a%20b?q=hi');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { id: 'a b', q: 'hi' } });
    expect(res.headers.get('cache-control')).toBe('no-store, private');
  });

  it('sends paged results as { data: items, meta }', async () => {
    const body = await (await call('GET', '/things')).json();
    expect(body).toEqual({
      data: [{ id: 1 }],
      meta: { page: 1, pageSize: 1, total: 1, totalPages: 1 },
    });
  });

  it('prefers static segments over params', async () => {
    expect(await (await call('GET', '/things/42/meta')).json()).toEqual({
      data: 'meta',
    });
    expect(
      await (await call('GET', '/things/fail/forbidden')).json(),
    ).toMatchObject({ error: { code: 'forbidden' } });
  });

  it('returns 201 with the parsed JSON body, and 400 for a body that is not JSON', async () => {
    const ok = await call('POST', '/things', {
      body: JSON.stringify({ a: 1 }),
      headers: { 'content-type': 'application/json' },
    });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ data: { a: 1 } });
    const bad = await call('POST', '/things', { body: '{nope' });
    expect(bad.status).toBe(400);
  });

  it('returns 204 with no body', async () => {
    const res = await call('DELETE', '/things/1');
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
  });

  it('maps AppError to its status and the standard error shape', async () => {
    const res = await call('GET', '/things/fail/forbidden');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: { code: 'forbidden', message: 'ไม่มีสิทธิ์ทำรายการนี้' },
    });
  });

  it("passes a handler's own Response through untouched", async () => {
    const res = await call('GET', '/things/csv/file');
    expect(res.headers.get('content-type')).toBe('text/csv');
    expect(await res.text()).toBe('a,b');
  });

  it('answers 405 with Allow when the path exists under other methods, 404 otherwise', async () => {
    const res = await call('PUT', '/things/1');
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')?.split(', ').sort()).toEqual([
      'DELETE',
      'GET',
    ]);
    expect((await call('GET', '/nothing/here')).status).toBe(404);
  });

  it('trusts X-Client-Ip only with the right internal key', async () => {
    process.env.INTERNAL_API_KEY = 'test-internal-key';
    const forwarded = { 'x-client-ip': '203.0.113.9', 'x-real-ip': '10.0.0.1' };
    const trusted = await call('GET', '/things/limited/x', {
      headers: { ...forwarded, 'x-internal-key': 'test-internal-key' },
    });
    expect(await trusted.json()).toEqual({ data: { ip: '203.0.113.9' } });
    const spoofed = await call('GET', '/things/limited/x', {
      headers: { ...forwarded, 'x-internal-key': 'wrong' },
    });
    expect(await spoofed.json()).toEqual({ data: { ip: '10.0.0.1' } });
    delete process.env.INTERNAL_API_KEY;
    const noKey = await call('GET', '/things/limited/x', {
      headers: forwarded,
    });
    expect(await noKey.json()).toEqual({ data: { ip: '10.0.0.1' } });
  });
});
