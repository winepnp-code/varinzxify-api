import {
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PGlite } from '@electric-sql/pglite';

import { hashPassword, LOCAL_DATA_DIR } from './local-database';

/**
 * Supabase Auth (/auth/v1) แบบย่อสำหรับพัฒนาบนเครื่อง: สมัคร (ยืนยันอีเมลอัตโนมัติ), เข้าสู่ระบบด้วยรหัสผ่าน,
 * refresh token, อ่าน/แก้ผู้ใช้, ออกจากระบบ — token เป็น JWT (HS256) แบบเดียวกับของจริง
 * ไม่รองรับ: OAuth (Google), 2FA, อีเมลรีเซ็ตรหัสผ่าน (เขียนลง console แทน)
 */

const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 60 * 60 * 24 * 365;

let secretCache: Buffer | undefined;
function secret(): Buffer {
  if (secretCache) return secretCache;
  const fromEnv = process.env.LOCAL_AUTH_SECRET;
  if (fromEnv) return (secretCache = Buffer.from(fromEnv));
  const file = join(LOCAL_DATA_DIR, 'auth-secret');
  if (!existsSync(file)) {
    mkdirSync(LOCAL_DATA_DIR, { recursive: true });
    writeFileSync(file, randomBytes(32).toString('base64url'));
  }
  return (secretCache = Buffer.from(readFileSync(file, 'utf8').trim()));
}

const b64 = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString('base64url');

export function signJwt(payload: Record<string, unknown>): string {
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${head}.${createHmac('sha256', secret()).update(head).digest('base64url')}`;
}

export function verifyJwt(token: string): Record<string, unknown> | null {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) return null;
  const expected = createHmac('sha256', secret()).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  try {
    const payload = JSON.parse(
      Buffer.from(p, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    if (typeof payload.exp === 'number' && payload.exp < Date.now() / 1000)
      return null;
    return payload;
  } catch {
    return null;
  }
}

function checkPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = scryptSync(
    password,
    Buffer.from(salt, 'base64url'),
    expected.length,
  );
  return timingSafeEqual(actual, expected);
}

interface UserRow {
  id: string;
  email: string;
  raw_user_meta_data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  last_sign_in_at: string | null;
  banned_until: string | null;
}

const iso = (v: string | Date | null) => (v ? new Date(v).toISOString() : null);

function userJson(u: UserRow) {
  return {
    id: u.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: u.email,
    email_confirmed_at: iso(u.created_at),
    confirmed_at: iso(u.created_at),
    phone: '',
    last_sign_in_at: iso(u.last_sign_in_at),
    banned_until: iso(u.banned_until),
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {
      ...u.raw_user_meta_data,
      email: u.email,
      email_verified: true,
      sub: u.id,
    },
    identities: [],
    factors: [],
    is_anonymous: false,
    created_at: iso(u.created_at),
    updated_at: iso(u.updated_at),
  };
}

function session(u: UserRow, issuer: string, sessionId: string = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  const user = userJson(u);
  const access_token = signJwt({
    iss: issuer,
    aud: 'authenticated',
    sub: u.id,
    email: u.email,
    phone: '',
    role: 'authenticated',
    aal: 'aal1',
    amr: [{ method: 'password', timestamp: now }],
    session_id: sessionId,
    // เวลาออก token ละเอียดระดับ ms ใช้เทียบกับการยกเลิก session (sessionAlive)
    iat_ms: Date.now(),
    is_anonymous: false,
    app_metadata: user.app_metadata,
    user_metadata: user.user_metadata,
    iat: now,
    exp: now + ACCESS_TTL,
  });
  const refresh_token = signJwt({
    typ: 'refresh',
    sub: u.id,
    sid: sessionId,
    iat_ms: Date.now(),
    iat: now,
    exp: now + REFRESH_TTL,
  });
  return {
    access_token,
    token_type: 'bearer',
    expires_in: ACCESS_TTL,
    expires_at: now + ACCESS_TTL,
    refresh_token,
    user,
  };
}

export interface AuthReply {
  status: number;
  body: unknown;
}
const fail = (status: number, error_code: string, msg: string): AuthReply => ({
  status,
  body: { code: status, error_code, msg },
});

const USER_COLS =
  'id, email, raw_user_meta_data, created_at, updated_at, last_sign_in_at, banned_until';

async function userById(db: PGlite, id: string) {
  return (
    (
      await db.query<UserRow>(
        `select ${USER_COLS} from auth.users where id = $1`,
        [id],
      )
    ).rows[0] ?? null
  );
}

/**
 * ยกเลิก session แบบ Supabase จริง (ข้อ 1/17 การตรวจความปลอดภัย):
 * - ออกจากระบบ (scope local) = ยกเลิก session นี้ · global = ทุก session · others = ทุก session ยกเว้นนี้
 * - เปลี่ยนรหัสผ่าน = ยกเลิก session อื่นทั้งหมด (แอดมิน/API เปลี่ยนให้ = ยกเลิกทุก session)
 * token ที่ถูกยกเลิกใช้เรียก GET user (API ใช้ตรวจตัวตน) และต่ออายุไม่ได้
 */
async function sessionTables(db: PGlite) {
  await db.exec(`create table if not exists auth.local_revoked_sessions (session_id text primary key, revoked_at timestamptz not null default now());
    create table if not exists auth.local_session_floor (user_id uuid primary key, not_before bigint not null, keep_session text)`);
}
async function revokeSession(db: PGlite, sessionId: string) {
  await sessionTables(db);
  await db.query('insert into auth.local_revoked_sessions (session_id) values ($1) on conflict do nothing', [sessionId]);
}
async function revokeUserSessions(db: PGlite, userId: string, keepSession: string | null) {
  await sessionTables(db);
  await db.query(
    `insert into auth.local_session_floor (user_id, not_before, keep_session) values ($1, $2, $3)
     on conflict (user_id) do update set not_before = excluded.not_before, keep_session = excluded.keep_session`,
    [userId, Date.now(), keepSession],
  );
}
async function sessionAlive(db: PGlite, userId: string, sessionId: unknown, claims: Record<string, unknown>) {
  const issuedAt = typeof claims.iat_ms === 'number' ? claims.iat_ms : typeof claims.iat === 'number' ? claims.iat * 1000 : 0;
  await sessionTables(db);
  const sid = typeof sessionId === 'string' ? sessionId : '';
  if (sid && (await db.query('select 1 from auth.local_revoked_sessions where session_id = $1', [sid])).rows.length) return false;
  const floor = (await db.query<{ not_before: string; keep_session: string | null }>('select not_before, keep_session from auth.local_session_floor where user_id = $1', [userId])).rows[0];
  if (!floor || (floor.keep_session && floor.keep_session === sid)) return true;
  // token ที่ออกก่อนเวลาที่ยกเลิก = ใช้ไม่ได้
  return issuedAt >= Number(floor.not_before);
}

const bearerSid = (headers: Headers) => {
  const auth = headers.get('authorization') ?? '';
  const c = auth.startsWith('Bearer ') ? verifyJwt(auth.slice(7)) : null;
  return typeof c?.session_id === 'string' ? c.session_id : null;
};

async function bearerUser(db: PGlite, headers: Headers) {
  const auth = headers.get('authorization') ?? '';
  const claims = auth.startsWith('Bearer ') ? verifyJwt(auth.slice(7)) : null;
  if (!claims || claims.typ === 'refresh' || typeof claims.sub !== 'string')
    return null;
  if (!(await sessionAlive(db, claims.sub, claims.session_id, claims))) return null;
  const u = await userById(db, claims.sub);
  return u && !isBanned(u) ? u : null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isBanned = (u: UserRow) =>
  Boolean(u.banned_until && new Date(u.banned_until).getTime() > Date.now());
const BANNED = (): AuthReply => fail(400, 'user_banned', 'User is banned');

/** ban_duration แบบ GoTrue: "none" = ปลดแบน, "876000h" / "30m" / "10s" */
function banUntil(duration: string): string | null | undefined {
  if (duration === 'none') return null;
  const m = /^(\d+)(h|m|s)$/.exec(duration);
  if (!m) return undefined;
  const ms =
    Number(m[1]) *
    { h: 3_600_000, m: 60_000, s: 1000 }[m[2] as 'h' | 'm' | 's'];
  return new Date(Date.now() + ms).toISOString();
}

/** /auth/v1/admin/users/:id — เรียกได้เฉพาะ API (service role) */
async function handleAdmin(
  db: PGlite,
  method: string,
  id: string,
  body: Record<string, unknown>,
): Promise<AuthReply> {
  const u = await userById(db, id);
  if (!u) return fail(404, 'user_not_found', 'User not found');
  if (method === 'GET') return { status: 200, body: userJson(u) };
  if (method !== 'PUT')
    return fail(405, 'method_not_allowed', 'Method not allowed');
  if (typeof body.email === 'string') {
    const email = body.email.trim().toLowerCase();
    if (!EMAIL.test(email))
      return fail(
        400,
        'validation_failed',
        'Unable to validate email address: invalid format',
      );
    const taken = await db.query(
      'select 1 from auth.users where email = $1 and id <> $2',
      [email, id],
    );
    if (taken.rows.length)
      return fail(
        422,
        'email_exists',
        'A user with this email address has already been registered',
      );
    await db.query(
      'update auth.users set email = $2, updated_at = now() where id = $1',
      [id, email],
    );
  }
  if (typeof body.password === 'string') {
    if (body.password.length < 6)
      return fail(
        422,
        'weak_password',
        'Password should be at least 6 characters.',
      );
    await db.query(
      `insert into auth.local_credentials (user_id, password_hash) values ($1, $2)
       on conflict (user_id) do update set password_hash = excluded.password_hash`,
      [id, hashPassword(body.password)],
    );
    await revokeUserSessions(db, id, null);
  }
  const meta = body.user_metadata ?? body.data;
  if (meta && typeof meta === 'object') {
    await db.query(
      'update auth.users set raw_user_meta_data = raw_user_meta_data || $2::jsonb, updated_at = now() where id = $1',
      [id, JSON.stringify(meta)],
    );
  }
  if (typeof body.ban_duration === 'string') {
    const until = banUntil(body.ban_duration);
    if (until === undefined)
      return fail(400, 'validation_failed', 'invalid ban_duration');
    await db.query('update auth.users set banned_until = $2 where id = $1', [
      id,
      until,
    ]);
  }
  return { status: 200, body: userJson((await userById(db, id))!) };
}

/**
 * จำลอง admin generate_link ของ Supabase: signup (สร้างผู้ใช้ใหม่) · magiclink / recovery (ผู้ใช้ต้องมีอยู่แล้ว)
 * คืนรูปแบบเดียวกับของจริง: ข้อมูลผู้ใช้ + action_link + hashed_token + verification_type
 * (ของจริงเก็บสถานะ "ยังไม่ยืนยันอีเมล" ด้วย · ในเครื่องทุกบัญชีถือว่ายืนยันแล้ว)
 */
async function generateLink(
  db: PGlite,
  body: Record<string, unknown>,
): Promise<AuthReply> {
  const type = String(body.type ?? '');
  const email = String(body.email ?? '')
    .trim()
    .toLowerCase();
  if (!EMAIL.test(email))
    return fail(400, 'validation_failed', 'Unable to validate email address: invalid format');
  let u = (
    await db.query<UserRow>(`select ${USER_COLS} from auth.users where email = $1`, [email])
  ).rows[0];
  if (type === 'signup') {
    if (u)
      return fail(422, 'email_exists', 'A user with this email address has already been registered');
    const password = String(body.password ?? '');
    if (password.length < 6)
      return fail(422, 'weak_password', 'Password should be at least 6 characters.');
    const meta = (body.data ?? {}) as Record<string, unknown>;
    u = await db.transaction(async (tx) => {
      const { rows } = await tx.query<UserRow>(
        `insert into auth.users (email, raw_user_meta_data) values ($1, $2::jsonb) returning ${USER_COLS}`,
        [email, JSON.stringify(meta)],
      );
      await tx.query(
        'insert into auth.local_credentials (user_id, password_hash) values ($1, $2)',
        [rows[0]!.id, hashPassword(password)],
      );
      return rows[0]!;
    });
  } else if (type !== 'magiclink' && type !== 'recovery') {
    return fail(400, 'validation_failed', 'invalid link type');
  }
  if (!u) return fail(404, 'user_not_found', 'User with this email not found');
  const hashed = randomBytes(24).toString('hex');
  await db.query(
    `insert into auth.local_link_tokens (token_hash, user_id, type, expires_at)
     values ($1, $2, $3, now() + interval '1 hour')`,
    [hashed, u.id, type],
  );
  return {
    status: 200,
    body: {
      ...userJson(u),
      action_link: `local://verify?token=${hashed}&type=${type}`,
      email_otp: '000000',
      hashed_token: hashed,
      verification_type: type,
      redirect_to: String(body.redirect_to ?? ''),
    },
  };
}

export async function handleAuth(
  db: PGlite,
  method: string,
  path: string,
  url: URL,
  headers: Headers,
  body: Record<string, unknown>,
  issuer: string,
  trusted = false,
): Promise<AuthReply> {
  const adminUser = /^admin\/users\/([0-9a-f-]{36})\/?$/.exec(path);
  if (adminUser) {
    if (!trusted) return fail(403, 'not_admin', 'User not allowed');
    return handleAdmin(db, method, adminUser[1]!, body);
  }

  const route = `${method} ${path.replace(/\/$/, '')}`;

  // API สร้างลิงก์ยืนยันอีเมล/รีเซ็ตรหัสเอง (ไม่ให้ Supabase ส่งอีเมล) → users/auth-email.ts
  if (route === 'POST admin/generate_link') {
    if (!trusted) return fail(403, 'not_admin', 'User not allowed');
    return generateLink(db, body);
  }
  // กดลิงก์ในอีเมล → หน้าเว็บ /auth/confirm เรียก verifyOtp({ token_hash, type }) → ได้ session
  if (route === 'POST verify') {
    const hash = String(body.token_hash ?? '');
    const { rows } = await db.query<{ user_id: string }>(
      `delete from auth.local_link_tokens where token_hash = $1 and type = $2 and expires_at > now() returning user_id`,
      [hash, String(body.type ?? '')],
    );
    const u = rows[0] ? await userById(db, rows[0].user_id) : null;
    if (!u)
      return fail(403, 'otp_expired', 'Email link is invalid or has expired');
    if (isBanned(u)) return BANNED();
    return { status: 200, body: session(u, issuer) };
  }

  if (route === 'POST signup') {
    const email = String(body.email ?? '')
      .trim()
      .toLowerCase();
    const password = String(body.password ?? '');
    if (!EMAIL.test(email))
      return fail(
        400,
        'validation_failed',
        'Unable to validate email address: invalid format',
      );
    if (password.length < 6)
      return fail(
        422,
        'weak_password',
        'Password should be at least 6 characters.',
      );
    const exists = await db.query('select 1 from auth.users where email = $1', [
      email,
    ]);
    if (exists.rows.length)
      return fail(422, 'user_already_exists', 'User already registered');
    const meta = (body.data ?? {}) as Record<string, unknown>;
    const u = await db.transaction(async (tx) => {
      const { rows } = await tx.query<UserRow>(
        `insert into auth.users (email, raw_user_meta_data, last_sign_in_at) values ($1, $2::jsonb, now()) returning ${USER_COLS}`,
        [email, JSON.stringify(meta)],
      );
      await tx.query(
        'insert into auth.local_credentials (user_id, password_hash) values ($1, $2)',
        [rows[0]!.id, hashPassword(password)],
      );
      return rows[0]!;
    });
    return { status: 200, body: session(u, issuer) };
  }

  if (route === 'POST token') {
    const grant = url.searchParams.get('grant_type');
    if (grant === 'password') {
      const email = String(body.email ?? '')
        .trim()
        .toLowerCase();
      const { rows } = await db.query<UserRow & { password_hash: string }>(
        `select ${USER_COLS.split(', ')
          .map((c) => `u.${c}`)
          .join(', ')}, c.password_hash
           from auth.users u join auth.local_credentials c on c.user_id = u.id where u.email = $1`,
        [email],
      );
      const row = rows[0];
      if (
        !row ||
        !checkPassword(String(body.password ?? ''), row.password_hash)
      ) {
        return fail(400, 'invalid_credentials', 'Invalid login credentials');
      }
      if (isBanned(row)) return BANNED();
      await db.query(
        'update auth.users set last_sign_in_at = now() where id = $1',
        [row.id],
      );
      return {
        status: 200,
        body: session(
          { ...row, last_sign_in_at: new Date().toISOString() },
          issuer,
        ),
      };
    }
    if (grant === 'refresh_token') {
      const claims = verifyJwt(String(body.refresh_token ?? ''));
      if (
        !claims ||
        claims.typ !== 'refresh' ||
        typeof claims.sub !== 'string'
      ) {
        return fail(
          400,
          'refresh_token_not_found',
          'Invalid Refresh Token: Refresh Token Not Found',
        );
      }
      const u = await userById(db, claims.sub);
      if (!u)
        return fail(
          400,
          'refresh_token_not_found',
          'Invalid Refresh Token: Refresh Token Not Found',
        );
      if (isBanned(u)) return BANNED();
      if (!(await sessionAlive(db, u.id, claims.sid, claims)))
        return fail(
          400,
          'refresh_token_not_found',
          'Invalid Refresh Token: Refresh Token Not Found',
        );
      return {
        status: 200,
        body: session(u, issuer, typeof claims.sid === 'string' ? claims.sid : undefined),
      };
    }
    return fail(
      400,
      'unsupported_grant_type',
      'ใช้ได้เฉพาะเข้าสู่ระบบด้วยอีเมล/รหัสผ่านในโหมดพัฒนาบนเครื่อง',
    );
  }

  if (route === 'GET user') {
    const u = await bearerUser(db, headers);
    return u
      ? { status: 200, body: userJson(u) }
      : fail(
          401,
          'bad_jwt',
          'invalid JWT: unable to parse or verify signature',
        );
  }

  if (route === 'PUT user') {
    const u = await bearerUser(db, headers);
    if (!u)
      return fail(
        401,
        'bad_jwt',
        'invalid JWT: unable to parse or verify signature',
      );
    if (typeof body.password === 'string') {
      if (body.password.length < 6)
        return fail(
          422,
          'weak_password',
          'Password should be at least 6 characters.',
        );
      await db.query(
        'update auth.local_credentials set password_hash = $2 where user_id = $1',
        [u.id, hashPassword(body.password)],
      );
      await revokeUserSessions(db, u.id, bearerSid(headers));
    }
    // เปลี่ยนอีเมล: ของจริงส่งลิงก์ยืนยันไปอีเมลใหม่ก่อน · โหมดพัฒนาบนเครื่องเปลี่ยนทันที (ไม่มีระบบส่งอีเมล)
    if (typeof body.email === 'string' && body.email.trim()) {
      const email = body.email.trim().toLowerCase();
      const taken = await db.query(
        'select 1 from auth.users where email = $1 and id <> $2',
        [email, u.id],
      );
      if (taken.rows.length)
        return fail(422, 'email_exists', 'A user with this email address has already been registered');
      await db.query(
        'update auth.users set email = $2, updated_at = now() where id = $1',
        [u.id, email],
      );
      console.info(
        `[local-supabase] เปลี่ยนอีเมลเป็น ${email} — โหมดพัฒนาบนเครื่องข้ามการยืนยันทางอีเมล`,
      );
    }
    if (body.data && typeof body.data === 'object') {
      await db.query(
        `update auth.users set raw_user_meta_data = raw_user_meta_data || $2::jsonb, updated_at = now() where id = $1`,
        [u.id, JSON.stringify(body.data)],
      );
    }
    return { status: 200, body: userJson((await userById(db, u.id))!) };
  }

  if (route === 'POST logout') {
    const u = await bearerUser(db, headers);
    const sid = bearerSid(headers);
    if (u) {
      const scope = url.searchParams.get('scope') ?? 'global';
      if (scope === 'local' && sid) await revokeSession(db, sid);
      else await revokeUserSessions(db, u.id, scope === 'others' ? sid : null);
    }
    return { status: 204, body: null };
  }

  if (route === 'POST recover') {
    console.info(
      `[local-supabase] ขอรีเซ็ตรหัสผ่าน: ${String(body.email ?? '')} — โหมดพัฒนาบนเครื่องไม่ส่งอีเมล (เข้าสู่ระบบแล้วเปลี่ยนรหัสที่หน้าบัญชีแทน)`,
    );
    return { status: 200, body: {} };
  }

  if (route === 'GET settings') {
    return {
      status: 200,
      body: {
        external: { email: true, google: false },
        disable_signup: false,
        mailer_autoconfirm: true,
      },
    };
  }

  if (route === 'GET .well-known/jwks.json')
    return { status: 200, body: { keys: [] } };

  if (path.startsWith('factors'))
    return fail(
      422,
      'mfa_unsupported',
      'การยืนยันตัวตน 2 ขั้นตอนยังไม่รองรับในโหมดพัฒนาบนเครื่อง',
    );

  if (path.startsWith('authorize'))
    return fail(
      400,
      'provider_disabled',
      'เข้าสู่ระบบด้วย Google, Facebook หรือ Discord ต้องตั้งค่าและเชื่อมต่อ Supabase โปรเจกต์จริง',
    );

  return fail(404, 'not_found', `ไม่รองรับ ${route} ในโหมดพัฒนาบนเครื่อง`);
}
