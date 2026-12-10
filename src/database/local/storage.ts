import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { PGlite } from '@electric-sql/pglite';

import { signJwt, verifyJwt } from './gotrue';
import { LOCAL_DATA_DIR } from './local-database';

/**
 * Supabase Storage (/storage/v1) แบบย่อ: ไฟล์เก็บที่ .local-data/storage/<bucket>/<path>
 * signed upload/download URL ใช้ token ที่เซ็นด้วยความลับของเครื่อง, bucket สาธารณะอ่านได้ตรง ๆ
 * จำกัดขนาด/ชนิดไฟล์ตาม storage.buckets เหมือนของจริง
 */

const ROOT = join(LOCAL_DATA_DIR, 'storage');

export interface StorageReply {
  status: number;
  body?: unknown;
  file?: { bytes: Uint8Array; contentType: string };
}
const fail = (status: number, message: string): StorageReply => ({
  status,
  body: {
    statusCode: String(status),
    error: status === 404 ? 'not_found' : 'Error',
    message,
  },
});

function safePath(p: string): string | null {
  const clean = decodeURIComponent(p).replace(/^\/+/, '');
  if (
    !clean ||
    clean.includes('..') ||
    clean.includes('\\') ||
    clean.includes('\0')
  )
    return null;
  return clean;
}

function token(
  kind: 'upload' | 'read',
  bucket: string,
  path: string,
  seconds: number,
) {
  return signJwt({
    typ: `storage-${kind}`,
    b: bucket,
    p: path,
    exp: Math.floor(Date.now() / 1000) + seconds,
  });
}

function tokenOk(
  t: string | null,
  kind: 'upload' | 'read',
  bucket: string,
  path: string,
): boolean {
  const claims = t ? verifyJwt(t) : null;
  return Boolean(
    claims &&
    claims.typ === `storage-${kind}` &&
    claims.b === bucket &&
    claims.p === path,
  );
}

async function bucketOf(db: PGlite, id: string) {
  const { rows } = await db.query<{
    public: boolean;
    file_size_limit: number | null;
    allowed_mime_types: string[] | null;
  }>(
    'select public, file_size_limit, allowed_mime_types from storage.buckets where id = $1',
    [id],
  );
  return rows[0] ?? null;
}

async function readFile(
  db: PGlite,
  bucket: string,
  path: string,
): Promise<StorageReply> {
  const { rows } = await db.query<{ content_type: string | null }>(
    'select content_type from storage.objects where bucket_id = $1 and name = $2',
    [bucket, path],
  );
  if (!rows[0]) return fail(404, 'Object not found');
  try {
    const bytes = readFileSync(join(ROOT, bucket, path));
    return {
      status: 200,
      file: {
        bytes,
        contentType: rows[0].content_type ?? 'application/octet-stream',
      },
    };
  } catch {
    return fail(404, 'Object not found');
  }
}

async function writeObject(
  db: PGlite,
  bucket: string,
  path: string,
  request: Request,
  upsert: boolean,
): Promise<StorageReply> {
  const b = await bucketOf(db, bucket);
  if (!b) return fail(404, 'Bucket not found');
  let bytes: Uint8Array;
  let contentType =
    request.headers.get('content-type') ?? 'application/octet-stream';
  if (contentType.startsWith('multipart/form-data')) {
    const form = await request.formData();
    const file = [...form.values()].find(
      (v): v is File => typeof v !== 'string',
    );
    if (!file) return fail(400, 'ไม่พบไฟล์ในคำขอ');
    bytes = new Uint8Array(await file.arrayBuffer());
    contentType = file.type || 'application/octet-stream';
  } else {
    bytes = new Uint8Array(await request.arrayBuffer());
  }
  if (b.file_size_limit && bytes.byteLength > b.file_size_limit)
    return fail(413, 'The object exceeded the maximum allowed size');
  if (
    b.allowed_mime_types?.length &&
    !b.allowed_mime_types.includes(contentType.split(';')[0]!.trim())
  ) {
    return fail(415, `mime type ${contentType} is not supported`);
  }
  const existing = await db.query(
    'select 1 from storage.objects where bucket_id = $1 and name = $2',
    [bucket, path],
  );
  if (existing.rows.length && !upsert)
    return fail(409, 'The resource already exists');
  const full = join(ROOT, bucket, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, bytes);
  const { rows } = await db.query<{ id: string }>(
    `insert into storage.objects (bucket_id, name, content_type, size, metadata)
     values ($1, $2, $3, $4, jsonb_build_object('size', $4::bigint, 'mimetype', $3::text))
     on conflict (bucket_id, name) do update set content_type = excluded.content_type, size = excluded.size,
       metadata = excluded.metadata, created_at = now()
     returning id`,
    [bucket, path, contentType, bytes.byteLength],
  );
  return { status: 200, body: { Key: `${bucket}/${path}`, Id: rows[0]!.id } };
}

/** path = part after /storage/v1/ ; trusted = called in-process by the API (service role) */
export async function handleStorage(
  db: PGlite,
  request: Request,
  path: string,
  trusted: boolean,
): Promise<StorageReply> {
  const url = new URL(request.url);
  const method = request.method;
  let m: RegExpMatchArray | null;

  // signed upload: API creates the URL, the browser PUTs the file with the token
  if ((m = path.match(/^object\/upload\/sign\/([^/]+)\/(.+)$/))) {
    const bucket = m[1]!;
    const p = safePath(m[2]!);
    if (!p) return fail(400, 'Invalid key');
    if (method === 'POST') {
      if (!trusted) return fail(403, 'ต้องสร้างลิงก์อัปโหลดจาก API เท่านั้น');
      const t = token('upload', bucket, p, 2 * 60 * 60);
      return {
        status: 200,
        body: {
          url: `/object/upload/sign/${bucket}/${encodeURI(p)}?token=${t}`,
          token: t,
        },
      };
    }
    if (method === 'PUT') {
      if (!tokenOk(url.searchParams.get('token'), 'upload', bucket, p))
        return fail(403, 'ลิงก์อัปโหลดไม่ถูกต้องหรือหมดอายุ');
      return writeObject(
        db,
        bucket,
        p,
        request,
        request.headers.get('x-upsert') === 'true',
      );
    }
  }

  // signed read URL
  if ((m = path.match(/^object\/sign\/([^/]+)\/(.+)$/))) {
    const bucket = m[1]!;
    const p = safePath(m[2]!);
    if (!p) return fail(400, 'Invalid key');
    if (method === 'POST') {
      if (!trusted) return fail(403, 'ต้องสร้างลิงก์จาก API เท่านั้น');
      const body = (await request.json().catch(() => ({}))) as {
        expiresIn?: number;
      };
      const t = token(
        'read',
        bucket,
        p,
        Math.max(1, Number(body.expiresIn) || 60),
      );
      return {
        status: 200,
        body: {
          signedURL: `/object/sign/${bucket}/${encodeURI(p)}?token=${t}`,
        },
      };
    }
    if (method === 'GET') {
      if (!tokenOk(url.searchParams.get('token'), 'read', bucket, p))
        return fail(400, 'ลิงก์ไม่ถูกต้องหรือหมดอายุ');
      return readFile(db, bucket, p);
    }
  }

  // public bucket
  if ((m = path.match(/^object\/public\/([^/]+)\/(.+)$/)) && method === 'GET') {
    const p = safePath(m[2]!);
    const b = await bucketOf(db, m[1]!);
    if (!p || !b?.public) return fail(404, 'Object not found');
    return readFile(db, m[1]!, p);
  }

  if (!trusted) return fail(403, 'ต้องเรียกผ่าน API เท่านั้น');

  // service role: remove many
  if ((m = path.match(/^object\/([^/]+)\/?$/)) && method === 'DELETE') {
    const bucket = m[1]!;
    const { prefixes } = (await request
      .json()
      .catch(() => ({ prefixes: [] }))) as { prefixes?: string[] };
    const removed: unknown[] = [];
    for (const raw of prefixes ?? []) {
      const p = safePath(raw);
      if (!p) continue;
      const { rows } = await db.query(
        'delete from storage.objects where bucket_id = $1 and name = $2 returning id, name, bucket_id',
        [bucket, p],
      );
      if (rows[0]) removed.push(rows[0]);
      rmSync(join(ROOT, bucket, p), { force: true });
    }
    return { status: 200, body: removed };
  }

  // service role: download / upload
  if ((m = path.match(/^object\/(?:authenticated\/)?([^/]+)\/(.+)$/))) {
    const p = safePath(m[2]!);
    if (!p) return fail(400, 'Invalid key');
    if (method === 'GET') return readFile(db, m[1]!, p);
    if (method === 'POST' || method === 'PUT')
      return writeObject(
        db,
        m[1]!,
        p,
        request,
        method === 'PUT' || request.headers.get('x-upsert') === 'true',
      );
  }

  return fail(404, `ไม่รองรับ ${method} /storage/v1/${path} ในโหมดพัฒนาบนเครื่อง`);
}
