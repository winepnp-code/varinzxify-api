import { createAdminClient } from './supabase-admin';

type AdminClient = ReturnType<typeof createAdminClient>;
let admin: AdminClient | undefined;

/** service-role client (ข้าม RLS) — ทุก service ต้องตรวจสิทธิ์เองก่อนเรียก */
export function db(): AdminClient {
  admin ??= createAdminClient();
  return admin;
}
