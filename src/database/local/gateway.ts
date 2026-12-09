import { handleAuth } from './gotrue';
import { localDb } from './local-database';
import { handleRest, RestError } from './postgrest';
import { handleStorage } from './storage';

/**
 * "Supabase จำลอง" สำหรับพัฒนาบนเครื่อง — ใช้เมื่อยังไม่ได้ตั้งค่า SUPABASE_URL
 * supabase-js คุยกับที่นี่ได้เหมือน Supabase จริง: /rest/v1 (ฐานข้อมูล), /auth/v1 (ผู้ใช้), /storage/v1 (ไฟล์)
 * - API เรียกแบบ in-process (trusted = service role) ผ่าน localFetch
 * - เบราว์เซอร์/หน้าเว็บเรียกผ่าน HTTP ที่ /local-supabase/* ได้เฉพาะ auth และ storage ที่มี token เท่านั้น
 */
export const LOCAL_SUPABASE_PATH = '/local-supabase';
export const LOCAL_SERVICE_KEY = 'local-service-role';

export function localSupabaseUrl(): string {
  const api = (
    process.env.API_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    'http://localhost:3001'
  ).replace(/\/+$/, '');
  return `${api}${LOCAL_SUPABASE_PATH}`;
}

const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Response(
    body === null || body === undefined ? null : JSON.stringify(body),
    {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    },
  );

export async function handleLocalSupabase(
  request: Request,
  trusted: boolean,
): Promise<Response> {
  const url = new URL(request.url);
  const at = url.pathname.indexOf(LOCAL_SUPABASE_PATH);
  const rest = url.pathname
    .slice(at + LOCAL_SUPABASE_PATH.length)
    .replace(/^\/+/, '');
  const [service, version, ...parts] = rest.split('/');
  const path = parts.join('/');
  const db = await localDb();

  if (service === 'rest' && version === 'v1') {
    if (!trusted) return json(401, { message: 'ฐานข้อมูลเรียกได้จาก API เท่านั้น' });
    const body = ['POST', 'PATCH', 'PUT'].includes(request.method)
      ? await request.json().catch(() => null)
      : null;
    try {
      const res = await handleRest(db, {
        method: request.method,
        path,
        query: url.searchParams,
        headers: request.headers,
        body,
      });
      return res.empty || res.body === null
        ? new Response(null, {
            status: res.status === 200 && res.empty ? 200 : res.status,
            headers: res.headers,
          })
        : json(res.status, res.body, res.headers);
    } catch (err) {
      const e =
        err instanceof RestError
          ? err
          : new RestError(500, 'PGRST000', String(err));
      return json(e.status, e.body());
    }
  }

  if (service === 'auth' && version === 'v1') {
    const body =
      request.method === 'GET'
        ? {}
        : ((await request.json().catch(() => ({}))) as Record<string, unknown>);
    const reply = await handleAuth(
      db,
      request.method,
      path,
      url,
      request.headers,
      body,
      `${localSupabaseUrl()}/auth/v1`,
      trusted,
    );
    return reply.status === 204
      ? new Response(null, { status: 204 })
      : json(reply.status, reply.body);
  }

  if (service === 'storage' && version === 'v1') {
    const reply = await handleStorage(db, request, path, trusted);
    if (reply.file) {
      return new Response(reply.file.bytes as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': reply.file.contentType,
          'Cache-Control': 'private, max-age=60',
        },
      });
    }
    return json(reply.status, reply.body ?? null);
  }

  return json(404, { message: `ไม่รองรับ /${rest} ในโหมดพัฒนาบนเครื่อง` });
}

/** fetch สำหรับ supabase-js ฝั่ง API: ส่งเข้า gateway ในโปรเซสเดียวกัน ไม่ผ่านเครือข่าย */
export const localFetch: typeof fetch = async (input, init) => {
  const request =
    input instanceof Request
      ? new Request(input, init)
      : new Request(String(input), init);
  return handleLocalSupabase(request, true);
};
