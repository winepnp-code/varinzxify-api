import { randomBytes, scryptSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

import { resetSchemaCache } from './postgrest';

/**
 * ฐานข้อมูลสำหรับพัฒนาบนเครื่อง (ใช้เมื่อยังไม่ได้ตั้งค่า SUPABASE_URL)
 * Postgres จริงที่รันใน Node ผ่าน PGlite — ไม่ต้องมี Docker
 * ครั้งแรกรัน: schema auth จำลอง → migrations → seed → บัญชีแอดมิน (LOCAL_ADMIN_EMAIL / LOCAL_ADMIN_PASSWORD)
 * ข้อมูลเก็บที่ varinzxify-api/.local-data/ (ลบโฟลเดอร์นี้ = เริ่มฐานข้อมูลใหม่)
 */
export const LOCAL_DATA_DIR =
  process.env.LOCAL_DATA_DIR ?? join(process.cwd(), '.local-data');
const SUPABASE_DIR = join(process.cwd(), 'supabase');
const MIGRATIONS_DIR = join(SUPABASE_DIR, 'migrations');

const globalForDb = globalThis as unknown as {
  __localDb?: Promise<PGlite>;
};
let migratedForModule: Promise<PGlite> | undefined;
let migrationsStamp = 0;
let checkAfter = 0;

/** ฐานข้อมูลตัวเดียวทั้งโปรเซส (รอดจาก hot reload ของ next dev) */
export function localDb(): Promise<PGlite> {
  const existing = globalForDb.__localDb;
  const now = Date.now();
  if (existing && existing === migratedForModule && now < checkAfter)
    return existing;
  checkAfter = now + 1500;
  const stamp = statSync(MIGRATIONS_DIR).mtimeMs;
  if (existing && existing === migratedForModule && migrationsStamp === stamp)
    return existing;
  migrationsStamp = stamp;

  // เมื่อ Next โหลดโมดูลใหม่ ให้ตรวจ migration บน connection เดิมก่อนตอบ API
  const checked = existing
    ? existing.then(async (db) => {
        await migrate(db);
        return db;
      })
    : open();
  migratedForModule = globalForDb.__localDb = checked;
  void checked.catch(() => {
    if (globalForDb.__localDb === checked) globalForDb.__localDb = existing;
  });
  return checked;
}

/** สำหรับเทสต์: ฐานข้อมูลในหน่วยความจำ */
export function useMemoryDb(): Promise<PGlite> {
  migrationsStamp = statSync(MIGRATIONS_DIR).mtimeMs;
  migratedForModule = globalForDb.__localDb = open('memory://');
  return globalForDb.__localDb;
}

async function open(dataDir?: string): Promise<PGlite> {
  const dir = dataDir ?? join(LOCAL_DATA_DIR, 'pg');
  if (!dataDir) mkdirSync(LOCAL_DATA_DIR, { recursive: true });
  const db = await PGlite.create({ dataDir: dir, extensions: { pgcrypto } });
  await migrate(db);
  return db;
}

/** Supabase เติมส่วนนี้ให้เองบนของจริง: role, schema auth และ storage */
const AUTH_SCHEMA = `
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role bypassrls; end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  raw_user_meta_data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_sign_in_at timestamptz,
  banned_until timestamptz
);
alter table auth.users add column if not exists banned_until timestamptz;
create table if not exists auth.local_credentials (
  user_id uuid primary key references auth.users (id) on delete cascade,
  password_hash text not null
);
-- ลิงก์ยืนยันอีเมล/รีเซ็ตรหัสที่ API สร้างเอง (gotrue.ts admin/generate_link → verify)
create table if not exists auth.local_link_tokens (
  token_hash text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  type text not null,
  expires_at timestamptz not null
);
create or replace function auth.uid() returns uuid language sql stable as
  $f$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $f$;
create or replace function auth.role() returns text language sql stable as
  $f$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'service_role') $f$;
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated;
create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key, name text not null, public boolean not null default false,
  file_size_limit bigint, allowed_mime_types text[]
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text not null,
  content_type text,
  size bigint,
  created_at timestamptz not null default now(),
  unique (bucket_id, name)
);
-- เหมือน Supabase จริง: ขนาด/ชนิดไฟล์อยู่ใน metadata (storage_usage() อ่านจากตรงนี้) · แถวเก่าเติมจากคอลัมน์ size
alter table storage.objects add column if not exists metadata jsonb;
update storage.objects set metadata = jsonb_build_object('size', size, 'mimetype', content_type) where metadata is null;
create or replace function storage.foldername(name text) returns text[] language sql immutable as
  $f$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $f$;
create schema if not exists local_meta;
create table if not exists local_meta.migrations (name text primary key, applied_at timestamptz not null default now());
`;

async function migrate(db: PGlite) {
  await db.exec(AUTH_SCHEMA);
  const done = new Set(
    (
      await db.query<{ name: string }>('select name from local_meta.migrations')
    ).rows.map((r) => r.name),
  );
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const fresh = done.size === 0;
  for (const file of files) {
    if (done.has(file)) continue;
    await db.transaction(async (tx) => {
      await tx.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
      await tx.query('insert into local_meta.migrations (name) values ($1)', [
        file,
      ]);
    });
  }
  if (fresh && existsSync(join(SUPABASE_DIR, 'seed.sql'))) {
    await db.exec(readFileSync(join(SUPABASE_DIR, 'seed.sql'), 'utf8'));
  }
  await seedAdmin(db);
  resetSchemaCache(db);
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

/** บัญชีแอดมินแรกของฐานข้อมูลบนเครื่อง: Super Admin จาก LOCAL_ADMIN_EMAIL / LOCAL_ADMIN_PASSWORD */
async function seedAdmin(db: PGlite) {
  const email = process.env.LOCAL_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.LOCAL_ADMIN_PASSWORD;
  if (!email || !password) return;
  await db.transaction(async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `insert into auth.users (email, raw_user_meta_data)
       values ($1, $2::jsonb)
       on conflict (email) do update set email = excluded.email
       returning id`,
      [email, JSON.stringify({ display_name: 'Admin' })],
    );
    const id = rows[0]!.id;
    await tx.query(
      `insert into auth.local_credentials (user_id, password_hash)
       values ($1, $2)
       on conflict (user_id) do update set password_hash = excluded.password_hash`,
      [id, hashPassword(password)],
    );
    await tx.query(
      `insert into public.user_roles (user_id, role_code) values ($1, 'super_admin') on conflict do nothing`,
      [id],
    );
  });
}
