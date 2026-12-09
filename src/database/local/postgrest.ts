import type { PGlite, Transaction } from '@electric-sql/pglite';

/**
 * PostgREST (/rest/v1) แบบย่อสำหรับฐานข้อมูลบนเครื่อง — รองรับเท่าที่ supabase-js ในโปรเจกต์นี้ใช้:
 * select + embed ความสัมพันธ์ (alias:table!hint!inner(...), table(count)), ตัวกรอง eq/neq/gt/gte/lt/lte/like/ilike/is/in/fts,
 * not., or=(...)/and=(...), order, limit/offset, count=exact, single, insert/upsert/update/delete และ rpc
 */

type Queryable = PGlite | Transaction;

interface Relation {
  name: string;
  from: string;
  fromCols: string[];
  to: string;
  toCols: string[];
}
interface Fn {
  name: string;
  argNames: string[];
  argTypes: string[];
  returnsSet: boolean;
  returnsComposite: boolean;
  returnsVoid: boolean;
}
interface Schema {
  columns: Map<string, Set<string>>;
  primaryKeys: Map<string, string[]>;
  relations: Relation[];
  functions: Map<string, Fn[]>;
}

const schemas = new WeakMap<PGlite, Promise<Schema>>();

function loadSchema(db: PGlite): Promise<Schema> {
  let s = schemas.get(db);
  if (!s) {
    s = readSchema(db);
    schemas.set(db, s);
  }
  return s;
}

async function readSchema(db: PGlite): Promise<Schema> {
  const columns = new Map<string, Set<string>>();
  const cols = await db.query<{ t: string; c: string }>(
    `select table_name t, column_name c from information_schema.columns where table_schema = 'public'`,
  );
  for (const { t, c } of cols.rows) {
    if (!columns.has(t)) columns.set(t, new Set());
    columns.get(t)!.add(c);
  }
  const keys = await db.query<{
    name: string;
    kind: string;
    t: string;
    ft: string | null;
    cols: string[];
    fcols: string[] | null;
  }>(
    `select c.conname name, c.contype kind, rel.relname t, frel.relname ft,
            array(select a.attname from unnest(c.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.i)::text[] cols,
            case when c.contype = 'f' then array(select a.attname from unnest(c.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by k.i)::text[] end fcols
       from pg_constraint c
       join pg_class rel on rel.oid = c.conrelid
       join pg_namespace n on n.oid = rel.relnamespace and n.nspname = 'public'
       left join pg_class frel on frel.oid = c.confrelid
      where c.contype in ('f', 'p')`,
  );
  const primaryKeys = new Map<string, string[]>();
  const relations: Relation[] = [];
  for (const k of keys.rows) {
    if (k.kind === 'p') primaryKeys.set(k.t, k.cols);
    else if (k.ft)
      relations.push({
        name: k.name,
        from: k.t,
        fromCols: k.cols,
        to: k.ft,
        toCols: k.fcols ?? [],
      });
  }
  const fns = await db.query<{
    name: string;
    arg_names: string[] | null;
    arg_types: string[];
    retset: boolean;
    composite: boolean;
    void: boolean;
  }>(
    `select p.proname name, p.proargnames arg_names,
            array(select format_type(t, null) from unnest(p.proargtypes) t)::text[] arg_types,
            p.proretset retset,
            (rt.typtype = 'c' or rt.typname = 'record') composite,
            rt.typname = 'void' void
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
       join pg_type rt on rt.oid = p.prorettype`,
  );
  const functions = new Map<string, Fn[]>();
  for (const f of fns.rows) {
    const list = functions.get(f.name) ?? [];
    list.push({
      name: f.name,
      argNames: (f.arg_names ?? []).slice(0, f.arg_types.length),
      argTypes: f.arg_types,
      returnsSet: f.retset,
      returnsComposite: f.composite,
      returnsVoid: f.void,
    });
    functions.set(f.name, list);
  }
  return { columns, primaryKeys, relations, functions };
}

/** หลัง migration ใหม่ต้องอ่าน schema ใหม่ */
export function resetSchemaCache(db: PGlite) {
  schemas.delete(db);
}

/* ---------------- errors ---------------- */

export class RestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: string | null = null,
    readonly hint: string | null = null,
  ) {
    super(message);
  }
  body() {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
      hint: this.hint,
    };
  }
}

const STATUS_BY_SQLSTATE: Record<string, number> = {
  '23505': 409,
  '23503': 409,
  '23P01': 409,
  '42501': 403,
  P0001: 400,
  P0002: 404,
};

export function toRestError(err: unknown): RestError {
  if (err instanceof RestError) return err;
  const e = err as {
    code?: string;
    message?: string;
    detail?: string;
    hint?: string;
  };
  const code = e.code ?? '';
  const status =
    STATUS_BY_SQLSTATE[code] ??
    (code.startsWith('22') || code.startsWith('23') ? 400 : 400);
  return new RestError(
    status,
    code || 'PGRST000',
    e.message ?? String(err),
    e.detail ?? null,
    e.hint ?? null,
  );
}

/* ---------------- parsing ---------------- */

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

/** split by a separator at depth 0, honouring (...) and "..." */
function splitTop(s: string, sep = ','): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '"' && s[i - 1] !== '\\') quoted = !quoted;
    if (!quoted) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === sep && depth === 0) {
        out.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur !== '' || out.length) out.push(cur);
  return out;
}

type SelectItem =
  | { kind: 'star' }
  | { kind: 'col'; name: string; alias: string; cast: string | null }
  | { kind: 'count'; alias: string }
  | {
      kind: 'embed';
      alias: string;
      table: string;
      hint: string | null;
      inner: boolean;
      children: SelectItem[];
    };

function parseSelect(s: string): SelectItem[] {
  return splitTop(s || '*')
    .map((part) => part.trim())
    .filter(Boolean)
    .map(parseSelectItem);
}

function parseSelectItem(part: string): SelectItem {
  if (part === '*') return { kind: 'star' };
  const open = part.indexOf('(');
  if (open > 0 && part.endsWith(')')) {
    let head = part.slice(0, open);
    const inner = part.slice(open + 1, -1);
    let alias: string | null = null;
    const colon = head.indexOf(':');
    if (colon > 0) {
      alias = head.slice(0, colon);
      head = head.slice(colon + 1);
    }
    const [table, ...hints] = head.split('!');
    let isInner = false;
    let hint: string | null = null;
    for (const h of hints) {
      if (h === 'inner') isInner = true;
      else if (h !== 'left') hint = h;
    }
    return {
      kind: 'embed',
      alias: alias ?? table!,
      table: table!,
      hint,
      inner: isInner,
      children: parseSelect(inner),
    };
  }
  let name = part;
  let alias: string | null = null;
  const colon = name.indexOf(':');
  if (colon > 0 && name[colon + 1] !== ':') {
    alias = name.slice(0, colon);
    name = name.slice(colon + 1);
  }
  let cast: string | null = null;
  const castAt = name.indexOf('::');
  if (castAt > 0) {
    cast = name.slice(castAt + 2);
    name = name.slice(0, castAt);
  }
  if (name === 'count') return { kind: 'count', alias: alias ?? 'count' };
  return {
    kind: 'col',
    name,
    alias: alias ?? name.replace(/^.*->>?/, ''),
    cast,
  };
}

type Cond =
  | {
      kind: 'op';
      col: string;
      op: string;
      arg: string | null;
      value: string;
      negate: boolean;
    }
  | { kind: 'group'; join: 'and' | 'or'; negate: boolean; items: Cond[] };

const OPS = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'ilike',
  'is',
  'in',
  'fts',
  'plfts',
  'phfts',
  'wfts',
  'cs',
  'cd',
  'ov',
  'isdistinct',
  'match',
  'imatch',
]);

/** key=value from the query string, e.g. status=eq.active, products.status=eq.active, or=(a.eq.1,b.is.null) */
function parseFilter(key: string, value: string): { path: string; cond: Cond } {
  const segs = key.split('.');
  const last = segs.pop()!;
  if (last === 'or' || last === 'and') {
    let negate = false;
    if (segs[segs.length - 1] === 'not') {
      segs.pop();
      negate = true;
    }
    return { path: segs.join('.'), cond: parseGroup(last, value, negate) };
  }
  return { path: segs.join('.'), cond: parseOp(last, value) };
}

function parseGroup(join: 'and' | 'or', value: string, negate: boolean): Cond {
  const inner =
    value.startsWith('(') && value.endsWith(')') ? value.slice(1, -1) : value;
  return {
    kind: 'group',
    join,
    negate,
    items: splitTop(inner).map((c) => parseInline(c.trim())),
  };
}

/** a condition inside or=(...): col.op.value | col.not.op.value | and(...) | or(...) | not.and(...) */
function parseInline(c: string): Cond {
  const m = c.match(/^(not\.)?(and|or)\((.*)\)$/s);
  if (m) return parseGroup(m[2] as 'and' | 'or', `(${m[3]})`, Boolean(m[1]));
  // the column ends where an operator (optionally prefixed by not.) begins
  const parts = c.split('.');
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i]!.replace(/\(.*$/, '');
    if (
      OPS.has(p) ||
      (p === 'not' && OPS.has((parts[i + 1] ?? '').replace(/\(.*$/, '')))
    ) {
      return parseOp(parts.slice(0, i).join('.'), parts.slice(i).join('.'));
    }
  }
  throw new RestError(400, 'PGRST100', `"failed to parse logic tree (${c})"`);
}

function parseOp(col: string, value: string): Cond {
  let rest = value;
  let negate = false;
  if (rest.startsWith('not.')) {
    negate = true;
    rest = rest.slice(4);
  }
  const dot = rest.indexOf('.');
  if (dot < 0)
    throw new RestError(400, 'PGRST100', `"failed to parse filter (${value})"`);
  let op = rest.slice(0, dot);
  const v = rest.slice(dot + 1);
  let arg: string | null = null;
  const pm = op.match(/^(\w+)\((\w+)\)$/);
  if (pm) {
    op = pm[1]!;
    arg = pm[2]!;
  }
  if (!OPS.has(op))
    throw new RestError(400, 'PGRST100', `"unknown operator (${op})"`);
  return { kind: 'op', col, op, arg, value: v, negate };
}

function parseList(v: string): string[] {
  const inner = v.startsWith('(') && v.endsWith(')') ? v.slice(1, -1) : v;
  return splitTop(inner).map((s) => {
    const t = s.trim();
    return t.startsWith('"') && t.endsWith('"')
      ? t.slice(1, -1).replace(/\\"/g, '"')
      : t;
  });
}

/* ---------------- SQL building ---------------- */

class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

interface Ctx {
  schema: Schema;
  params: Params;
  /** filters by embed path ("" = root) */
  filters: Map<string, Cond[]>;
  counter: { n: number };
}

function colRef(alias: string, col: string): string {
  const m = col.match(/^([^-]+)((?:->>?[^-]+)+)$/);
  if (!m) return `${alias}.${q(col)}`;
  let expr = `${alias}.${q(m[1]!)}`;
  for (const step of m[2]!.matchAll(/(->>?)([^-]+)/g)) {
    const key = step[2]!;
    expr += `${step[1]}${/^\d+$/.test(key) ? key : `'${key.replace(/'/g, "''")}'`}`;
  }
  return expr;
}

function condSql(c: Cond, alias: string, ctx: Ctx): string {
  if (c.kind === 'group') {
    const parts = c.items.map((i) => condSql(i, alias, ctx));
    const sql = `(${parts.join(c.join === 'or' ? ' or ' : ' and ')})`;
    return c.negate ? `not ${sql}` : sql;
  }
  const ref = colRef(alias, c.col);
  let sql: string;
  switch (c.op) {
    case 'eq':
      sql = `${ref} = ${ctx.params.add(c.value)}`;
      break;
    case 'neq':
      sql = `${ref} <> ${ctx.params.add(c.value)}`;
      break;
    case 'gt':
      sql = `${ref} > ${ctx.params.add(c.value)}`;
      break;
    case 'gte':
      sql = `${ref} >= ${ctx.params.add(c.value)}`;
      break;
    case 'lt':
      sql = `${ref} < ${ctx.params.add(c.value)}`;
      break;
    case 'lte':
      sql = `${ref} <= ${ctx.params.add(c.value)}`;
      break;
    case 'like':
      sql = `${ref}::text like ${ctx.params.add(c.value.replace(/\*/g, '%'))}`;
      break;
    case 'ilike':
      sql = `${ref}::text ilike ${ctx.params.add(c.value.replace(/\*/g, '%'))}`;
      break;
    case 'match':
      sql = `${ref}::text ~ ${ctx.params.add(c.value)}`;
      break;
    case 'imatch':
      sql = `${ref}::text ~* ${ctx.params.add(c.value)}`;
      break;
    case 'is': {
      const v = c.value.toLowerCase();
      if (!['null', 'true', 'false', 'unknown'].includes(v))
        throw new RestError(400, 'PGRST100', `"invalid is value (${c.value})"`);
      sql = `${ref} is ${v}`;
      break;
    }
    case 'isdistinct':
      sql = `${ref} is distinct from ${ctx.params.add(c.value)}`;
      break;
    case 'in': {
      const list = parseList(c.value);
      sql = list.length
        ? `${ref} in (${list.map((v) => ctx.params.add(v)).join(', ')})`
        : 'false';
      break;
    }
    case 'cs':
      sql = `${ref} @> ${ctx.params.add(arrayOrJson(c.value))}`;
      break;
    case 'cd':
      sql = `${ref} <@ ${ctx.params.add(arrayOrJson(c.value))}`;
      break;
    case 'ov':
      sql = `${ref} && ${ctx.params.add(arrayOrJson(c.value))}`;
      break;
    default: {
      const fn = {
        fts: 'to_tsquery',
        plfts: 'plainto_tsquery',
        phfts: 'phraseto_tsquery',
        wfts: 'websearch_to_tsquery',
      }[c.op]!;
      const config = c.arg ? `${ctx.params.add(c.arg)}::regconfig, ` : '';
      sql = `${ref} @@ ${fn}(${config}${ctx.params.add(c.value)})`;
    }
  }
  return c.negate ? `not (${sql})` : sql;
}

/** {a,b} and (a,b) array literals, or JSON */
function arrayOrJson(v: string): string {
  if (v.startsWith('(') && v.endsWith(')')) return `{${v.slice(1, -1)}}`;
  return v;
}

function findRelation(
  schema: Schema,
  parent: string,
  child: string,
  hint: string | null,
) {
  const candidates: { rel: Relation; toOne: boolean }[] = [];
  for (const rel of schema.relations) {
    if (rel.from === parent && rel.to === child)
      candidates.push({ rel, toOne: true });
    else if (rel.from === child && rel.to === parent)
      candidates.push({ rel, toOne: false });
  }
  const pick = hint
    ? candidates.filter(
        (c) =>
          c.rel.name === hint ||
          c.rel.fromCols.includes(hint) ||
          c.rel.toCols.includes(hint),
      )
    : candidates;
  if (pick.length === 0) {
    throw new RestError(
      400,
      'PGRST200',
      `Could not find a relationship between '${parent}' and '${child}' in the schema cache`,
    );
  }
  if (pick.length > 1) {
    throw new RestError(
      300,
      'PGRST201',
      `Could not embed because more than one relationship was found for '${parent}' and '${child}'`,
    );
  }
  return pick[0]!;
}

function joinSql(
  parentAlias: string,
  childAlias: string,
  r: { rel: Relation; toOne: boolean },
) {
  return r.rel.fromCols
    .map((fc, i) => {
      const tc = r.rel.toCols[i]!;
      return r.toOne
        ? `${childAlias}.${q(tc)} = ${parentAlias}.${q(fc)}`
        : `${childAlias}.${q(fc)} = ${parentAlias}.${q(tc)}`;
    })
    .join(' and ');
}

/** jsonb object for one row of `table` aliased as `alias` */
function objectSql(
  table: string,
  alias: string,
  items: SelectItem[],
  path: string,
  ctx: Ctx,
): string {
  const pieces: string[] = [];
  const pairs: string[] = [];
  for (const item of items) {
    if (item.kind === 'star') pieces.push(`to_jsonb(${alias})`);
    else if (item.kind === 'col') {
      const ref = colRef(alias, item.name);
      pairs.push(
        `'${item.alias.replace(/'/g, "''")}'`,
        item.cast ? `(${ref})::${item.cast}` : ref,
      );
    } else if (item.kind === 'count') {
      pairs.push(`'${item.alias}'`, `count(*)`);
    } else {
      pairs.push(
        `'${item.alias.replace(/'/g, "''")}'`,
        embedSql(table, alias, item, joinPath(path, item.alias), ctx),
      );
    }
  }
  for (let i = 0; i < pairs.length; i += 80)
    pieces.push(`jsonb_build_object(${pairs.slice(i, i + 80).join(', ')})`);
  return pieces.length ? pieces.join(' || ') : `'{}'::jsonb`;
}

const joinPath = (a: string, b: string) => (a ? `${a}.${b}` : b);

function embedWhere(
  parentTable: string,
  parentAlias: string,
  item: Extract<SelectItem, { kind: 'embed' }>,
  path: string,
  ctx: Ctx,
) {
  const r = findRelation(ctx.schema, parentTable, item.table, item.hint);
  const a = `e${++ctx.counter.n}`;
  const where = [joinSql(parentAlias, a, r)];
  for (const f of ctx.filters.get(path) ?? []) where.push(condSql(f, a, ctx));
  for (const child of item.children) {
    if (child.kind === 'embed' && child.inner)
      where.push(
        innerExists(item.table, a, child, joinPath(path, child.alias), ctx),
      );
  }
  return { r, a, where: where.join(' and ') };
}

function embedSql(
  parentTable: string,
  parentAlias: string,
  item: Extract<SelectItem, { kind: 'embed' }>,
  path: string,
  ctx: Ctx,
) {
  const { r, a, where } = embedWhere(parentTable, parentAlias, item, path, ctx);
  const from = `public.${q(item.table)} ${a}`;
  const onlyCount =
    item.children.length === 1 && item.children[0]!.kind === 'count';
  if (onlyCount) {
    const alias = (item.children[0] as { alias: string }).alias;
    const n = `(select count(*) from ${from} where ${where})`;
    return r.toOne
      ? `jsonb_build_object('${alias}', ${n})`
      : `jsonb_build_array(jsonb_build_object('${alias}', ${n}))`;
  }
  const obj = objectSql(item.table, a, item.children, path, ctx);
  return r.toOne
    ? `(select ${obj} from ${from} where ${where} limit 1)`
    : `coalesce((select jsonb_agg(${obj}) from ${from} where ${where}), '[]'::jsonb)`;
}

function innerExists(
  parentTable: string,
  parentAlias: string,
  item: Extract<SelectItem, { kind: 'embed' }>,
  path: string,
  ctx: Ctx,
) {
  const { a, where } = embedWhere(parentTable, parentAlias, item, path, ctx);
  return `exists (select 1 from public.${q(item.table)} ${a} where ${where})`;
}

/** WHERE for the root table: root filters + !inner embeds */
function rootWhere(
  table: string,
  alias: string,
  items: SelectItem[],
  ctx: Ctx,
): string {
  const where: string[] = [];
  for (const f of ctx.filters.get('') ?? []) where.push(condSql(f, alias, ctx));
  for (const item of items) {
    if (item.kind === 'embed' && item.inner)
      where.push(innerExists(table, alias, item, item.alias, ctx));
  }
  return where.length ? `where ${where.join(' and ')}` : '';
}

function orderSql(order: string | null, alias: string): string {
  if (!order) return '';
  const parts = splitTop(order).map((term) => {
    const segs = term.split('.');
    let dir = '';
    let nulls = '';
    const cols: string[] = [];
    for (const s of segs) {
      if (s === 'asc' || s === 'desc') dir = ` ${s}`;
      else if (s === 'nullsfirst') nulls = ' nulls first';
      else if (s === 'nullslast') nulls = ' nulls last';
      else cols.push(s);
    }
    return `${colRef(alias, cols.join('.'))}${dir}${nulls}`;
  });
  return `order by ${parts.join(', ')}`;
}

/* ---------------- request handling ---------------- */

const RESERVED = new Set([
  'select',
  'order',
  'limit',
  'offset',
  'columns',
  'on_conflict',
]);

export interface RestRequest {
  method: string;
  path: string; // after /rest/v1/
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
}
export interface RestResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  empty?: boolean;
}

function readFilters(query: URLSearchParams): Map<string, Cond[]> {
  const filters = new Map<string, Cond[]>();
  for (const [key, value] of query) {
    if (RESERVED.has(key)) continue;
    const { path, cond } = parseFilter(key, value);
    const list = filters.get(path) ?? [];
    list.push(cond);
    filters.set(path, list);
  }
  return filters;
}

function preferOf(headers: Headers) {
  const p = (headers.get('prefer') ?? '').split(',').map((s) => s.trim());
  return {
    count:
      p.includes('count=exact') ||
      p.includes('count=planned') ||
      p.includes('count=estimated'),
    representation: p.includes('return=representation'),
    mergeDuplicates: p.includes('resolution=merge-duplicates'),
    ignoreDuplicates: p.includes('resolution=ignore-duplicates'),
  };
}

const wantsObject = (headers: Headers) =>
  (headers.get('accept') ?? '').includes('vnd.pgrst.object+json');

function finish(
  rows: unknown[],
  req: RestRequest,
  status: number,
  total: number | null,
): RestResponse {
  const headers: Record<string, string> = {};
  if (total !== null || preferOf(req.headers).count) {
    const n = total ?? rows.length;
    headers['Content-Range'] = rows.length
      ? `0-${rows.length - 1}/${n}`
      : `*/${n}`;
  }
  if (wantsObject(req.headers)) {
    if (rows.length !== 1) {
      throw new RestError(
        406,
        'PGRST116',
        'JSON object requested, multiple (or no) rows returned',
        `The result contains ${rows.length} rows`,
      );
    }
    return { status, body: rows[0], headers };
  }
  return { status, body: rows, headers, empty: req.method === 'HEAD' };
}

export async function handleRest(
  db: PGlite,
  req: RestRequest,
): Promise<RestResponse> {
  const schema = await loadSchema(db);
  try {
    if (req.path.startsWith('rpc/')) return await rpc(db, schema, req);
    const table = decodeURIComponent(req.path.replace(/\/$/, ''));
    if (!schema.columns.has(table))
      throw new RestError(
        404,
        '42P01',
        `relation "public.${table}" does not exist`,
      );
    switch (req.method) {
      case 'GET':
      case 'HEAD':
        return await select(db, schema, table, req);
      case 'POST':
        return await insert(db, schema, table, req);
      case 'PATCH':
        return await update(db, schema, table, req);
      case 'DELETE':
        return await remove(db, schema, table, req);
      default:
        throw new RestError(
          405,
          'PGRST117',
          `Unsupported HTTP method: ${req.method}`,
        );
    }
  } catch (err) {
    const e = toRestError(err);
    if (
      e.status >= 500 ||
      ['42P01', '42703', '42883', '42601', 'PGRST200', 'PGRST100'].includes(
        e.code,
      )
    ) {
      console.error(
        '[local-supabase] rest error',
        req.method,
        req.path,
        req.query.toString(),
        e.message,
      );
    }
    throw e;
  }
}

function newCtx(schema: Schema, query: URLSearchParams): Ctx {
  return {
    schema,
    params: new Params(),
    filters: readFilters(query),
    counter: { n: 0 },
  };
}

async function select(
  db: PGlite,
  schema: Schema,
  table: string,
  req: RestRequest,
): Promise<RestResponse> {
  const ctx = newCtx(schema, req.query);
  const items = parseSelect(req.query.get('select') ?? '*');
  const obj = objectSql(table, 't0', items, '', ctx);
  const where = rootWhere(table, 't0', items, ctx);
  const limit = req.query.get('limit');
  const offset = req.query.get('offset');
  const sql = `select ${obj} as o from public.${q(table)} t0 ${where} ${orderSql(req.query.get('order'), 't0')}
    ${limit ? `limit ${Number(limit) | 0}` : ''} ${offset ? `offset ${Number(offset) | 0}` : ''}`;
  const rows =
    req.method === 'HEAD' && preferOf(req.headers).count
      ? []
      : (await db.query<{ o: unknown }>(sql, ctx.params.values)).rows.map(
          (r) => r.o,
        );
  let total: number | null = null;
  if (preferOf(req.headers).count) {
    const cctx = newCtx(schema, req.query);
    const cwhere = rootWhere(table, 't0', items, cctx);
    const c = await db.query<{ n: number }>(
      `select count(*)::int n from public.${q(table)} t0 ${cwhere}`,
      cctx.params.values,
    );
    total = c.rows[0]!.n;
  }
  return finish(rows, req, 200, total);
}

/** row objects → groups sharing the same keys (missing keys take the column default) */
function groupRows(rows: Record<string, unknown>[], known: Set<string>) {
  const groups = new Map<
    string,
    { cols: string[]; rows: Record<string, unknown>[] }
  >();
  for (const row of rows) {
    const cols = Object.keys(row)
      .filter((k) => known.has(k))
      .sort();
    const key = cols.join(',');
    if (!groups.has(key)) groups.set(key, { cols, rows: [] });
    groups.get(key)!.rows.push(row);
  }
  return [...groups.values()];
}

function returning(table: string, req: RestRequest, ctx: Ctx, cte: string) {
  const items = parseSelect(req.query.get('select') ?? '*');
  return `with m as (${cte}) select ${objectSql(table, 't0', items, '', ctx)} as o from m t0`;
}

async function insert(
  db: PGlite,
  schema: Schema,
  table: string,
  req: RestRequest,
): Promise<RestResponse> {
  const prefer = preferOf(req.headers);
  const list = (Array.isArray(req.body) ? req.body : [req.body]) as Record<
    string,
    unknown
  >[];
  const known = schema.columns.get(table)!;
  const conflict = (
    req.query.get('on_conflict') ??
    schema.primaryKeys.get(table)?.join(',') ??
    ''
  )
    .split(',')
    .map((s) => s.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const upsert = prefer.mergeDuplicates || prefer.ignoreDuplicates;
  const out: unknown[] = [];
  await db.transaction(async (tx) => {
    for (const group of groupRows(list, known)) {
      const ctx = newCtx(schema, new URLSearchParams());
      const p = ctx.params.add(JSON.stringify(group.rows));
      const colList = group.cols.map(q).join(', ');
      let sql = group.cols.length
        ? `insert into public.${q(table)} as t0 (${colList}) select ${colList} from jsonb_populate_recordset(null::public.${q(table)}, ${p}::jsonb)`
        : `insert into public.${q(table)} as t0 default values`;
      if (upsert && conflict.length) {
        const updates = group.cols.filter((c) => !conflict.includes(c));
        sql +=
          prefer.ignoreDuplicates || updates.length === 0
            ? ` on conflict (${conflict.map(q).join(', ')}) do nothing`
            : ` on conflict (${conflict.map(q).join(', ')}) do update set ${updates.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}`;
      }
      sql += ' returning t0.*';
      const res = await run(
        tx,
        returning(table, req, ctx, sql),
        ctx.params.values,
      );
      out.push(...res);
    }
  });
  if (!prefer.representation)
    return {
      status: 201,
      body: null,
      empty: true,
      headers: prefer.count ? { 'Content-Range': `*/${out.length}` } : {},
    };
  return finish(out, req, 201, null);
}

async function update(
  db: PGlite,
  schema: Schema,
  table: string,
  req: RestRequest,
): Promise<RestResponse> {
  const prefer = preferOf(req.headers);
  const known = schema.columns.get(table)!;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const cols = Object.keys(body).filter((k) => known.has(k));
  const ctx = newCtx(schema, req.query);
  const where = rootWhere(table, 't0', [], ctx);
  if (cols.length === 0)
    return finish([], req, prefer.representation ? 200 : 204, 0);
  const p = ctx.params.add(JSON.stringify(body));
  const colList = cols.map(q).join(', ');
  const sql = `update public.${q(table)} t0 set (${colList}) = (select ${colList} from jsonb_populate_record(null::public.${q(table)}, ${p}::jsonb)) ${where} returning t0.*`;
  const rows = await run(
    db,
    returning(table, req, ctx, sql),
    ctx.params.values,
  );
  if (!prefer.representation)
    return {
      status: 204,
      body: null,
      empty: true,
      headers: prefer.count ? { 'Content-Range': `*/${rows.length}` } : {},
    };
  return finish(rows, req, 200, null);
}

async function remove(
  db: PGlite,
  schema: Schema,
  table: string,
  req: RestRequest,
): Promise<RestResponse> {
  const prefer = preferOf(req.headers);
  const ctx = newCtx(schema, req.query);
  const where = rootWhere(table, 't0', [], ctx);
  const sql = `delete from public.${q(table)} t0 ${where} returning t0.*`;
  const rows = await run(
    db,
    returning(table, req, ctx, sql),
    ctx.params.values,
  );
  if (!prefer.representation)
    return {
      status: 204,
      body: null,
      empty: true,
      headers: prefer.count ? { 'Content-Range': `*/${rows.length}` } : {},
    };
  return finish(rows, req, 200, null);
}

async function run(
  db: Queryable,
  sql: string,
  params: unknown[],
): Promise<unknown[]> {
  return (await db.query<{ o: unknown }>(sql, params)).rows.map((r) => r.o);
}

async function rpc(
  db: PGlite,
  schema: Schema,
  req: RestRequest,
): Promise<RestResponse> {
  const name = req.path.slice(4).replace(/\/$/, '');
  const args: Record<string, unknown> =
    req.method === 'GET' || req.method === 'HEAD'
      ? Object.fromEntries([...req.query].filter(([k]) => !RESERVED.has(k)))
      : ((req.body ?? {}) as Record<string, unknown>);
  const given = Object.keys(args);
  const fn = (schema.functions.get(name) ?? []).find((f) =>
    given.every((k) => f.argNames.includes(k)),
  );
  if (!fn) {
    throw new RestError(
      404,
      'PGRST202',
      `Could not find the function public.${name}(${given.join(', ')}) in the schema cache`,
    );
  }
  const params = new Params();
  const used = fn.argNames
    .map((n, i) => ({ n, t: fn.argTypes[i]! }))
    .filter((a) => given.includes(a.n));
  const record = used.length
    ? `from jsonb_to_record(${params.add(JSON.stringify(args))}::jsonb) as r(${used.map((a) => `${q(a.n)} ${a.t}`).join(', ')})`
    : '';
  const call = `public.${q(name)}(${used.map((a) => `${q(a.n)} => r.${q(a.n)}`).join(', ')})`;
  let sql: string;
  if (fn.returnsSet) {
    sql = fn.returnsComposite
      ? `select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) as o ${record ? `${record}, lateral` : 'from'} ${call} x`
      : `select coalesce(jsonb_agg(to_jsonb(x.v)), '[]'::jsonb) as o ${record ? `${record}, lateral` : 'from'} ${call} as x(v)`;
  } else {
    sql = `select to_jsonb(${call}) as o ${record}`;
  }
  const { rows } = await db.query<{ o: unknown }>(sql, params.values);
  const result = rows[0]?.o ?? null;
  if (fn.returnsVoid) return { status: 204, body: null, empty: true };
  if (wantsObject(req.headers) && Array.isArray(result))
    return finish(result, req, 200, null);
  return { status: 200, body: result };
}
