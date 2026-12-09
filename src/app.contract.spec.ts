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

const segments = (path: string) =>
  path
    .replace(/\$\{[^}]+\}/g, 'x')
    .split('/')
    .filter(Boolean);

// Runs when varinzxify-client sits next to this folder (skipped if the api is checked out alone)
describe.skipIf(!existsSync(ENDPOINTS))('client ↔ api contract', () => {
  const table = sortRoutes(ROUTES);
  const calls = webCalls();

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

  it('has no duplicate routes', () => {
    const keys = ROUTES.map((r) => `${r.method} ${r.pattern}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });
});
