import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ROUTES } from './app.module';
import { resolve, sortRoutes } from './common/router/router';

/**
 * Contract between the two apps: every call the storefront makes (varinzxify-client/src/lib/api/endpoints.ts)
 * must hit a route that exists here with the same method. Catches renamed or removed endpoints.
 */
const ENDPOINTS = fileURLToPath(
  new URL('../../varinzxify-client/src/lib/api/endpoints.ts', import.meta.url),
);

const METHOD: Record<string, string> = {
  get: 'GET',
  page: 'GET',
  post: 'POST',
  postCsv: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
};

function webCalls(): { method: string; path: string }[] {
  const src = readFileSync(ENDPOINTS, 'utf8');
  const calls: { method: string; path: string }[] = [];
  // api.get<...>("/path") / api.page<...>(`/path/${seg(x)}`) and apiFetch("POST", "/path")
  for (const m of src.matchAll(
    /\bapi\.(get|page|post|postCsv|put|patch|delete)\b(?:<[^(]*>)?\(\s*(["`])([^"`]+)\2/g,
  )) {
    calls.push({ method: METHOD[m[1]!]!, path: m[3]! });
  }
  for (const m of src.matchAll(
    /\bapiFetch\(\s*"([A-Z]+)",\s*(["`])([^"`]+)\2/g,
  )) {
    calls.push({ method: m[1]!, path: m[3]! });
  }
  return calls;
}

// ตัด query string (?type=...) ออกก่อนเทียบเส้นทาง
const segments = (path: string) =>
  path
    .split('?')[0]!
    .replace(/\$\{[^}]+\}/g, 'x')
    .split('/')
    .filter(Boolean);

// เทียบกับหน้าเว็บ: รันเมื่อมีโฟลเดอร์ varinzxify-client ข้างๆ (โคลน repo API อย่างเดียว = ข้าม)
// อ่านไฟล์เฉพาะตอนมีไฟล์จริง — vitest รันตัว describe ตอนเก็บรายการเทสต์ แม้จะ skip ก็ตาม
const hasClient = existsSync(ENDPOINTS);
describe.skipIf(!hasClient)('client ↔ api contract', () => {
  const table = sortRoutes(ROUTES);
  const calls = hasClient ? webCalls() : [];

  it("finds the storefront's endpoint list", () => {
    expect(calls.length).toBeGreaterThan(80);
  });

  it.each(calls)('$method $path exists in the API', ({ method, path }) => {
    const found = resolve(table, method, segments(path));
    expect(
      found.route,
      `${method} ${path} → allowed: ${found.route ? '' : found.allowed.join(',') || 'none'}`,
    ).not.toBeNull();
  });
});

// ไม่ต้องพึ่งหน้าเว็บ: รันทุกครั้ง
it('API has no duplicate routes', () => {
  const keys = ROUTES.map((r) => `${r.method} ${r.pattern}`);
  expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
});
