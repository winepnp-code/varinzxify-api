import { isLocalSupabase } from '../../../database/supabase-admin';
import { handleLocalSupabase } from '../../../database/local/gateway';

/** Supabase จำลองสำหรับหน้าเว็บ (auth + storage) — ปิดเองเมื่อตั้งค่า Supabase จริง */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ORIGIN = process.env.SITE_URL ?? 'http://localhost:3000';
const siteUrl = URL.parse(ORIGIN);
const loopbackAlias =
  siteUrl?.hostname === 'localhost'
    ? siteUrl.origin.replace('://localhost', '://127.0.0.1')
    : undefined;

function cors(request: Request): Record<string, string> {
  const origin = request.headers.get('origin');
  if (!origin || (origin !== ORIGIN && origin !== loopbackAlias)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers':
      'authorization, apikey, content-type, x-client-info, x-supabase-api-version, x-upsert, cache-control, x-metadata',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

async function handle(request: Request): Promise<Response> {
  if (!isLocalSupabase()) return new Response('Not found', { status: 404 });
  const res = await handleLocalSupabase(request, false);
  for (const [k, v] of Object.entries(cors(request))) res.headers.set(k, v);
  return res;
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;

export function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: cors(request) });
}
