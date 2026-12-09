import { createClient } from '@supabase/supabase-js';

import type { Database } from './database.types';
import {
  LOCAL_SERVICE_KEY,
  localFetch,
  localSupabaseUrl,
} from './local/gateway';

/**
 * ยังไม่ได้ตั้งค่า Supabase = ใช้ Supabase จำลองบนเครื่อง (src/database/local) — เฉพาะตอนพัฒนา
 * production ต้องตั้ง SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (หรือ LOCAL_SUPABASE=true ถ้าตั้งใจใช้ตัวจำลอง)
 */
export function isLocalSupabase(): boolean {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  if (url && !url.includes('/local-supabase')) return false;
  return (
    process.env.NODE_ENV !== 'production' ||
    process.env.LOCAL_SUPABASE === 'true'
  );
}

/**
 * Client สิทธิ์ service role — ข้าม RLS ได้ ใช้เฉพาะโค้ดฝั่งเซิร์ฟเวอร์
 * (route handler, server action, webhook) ห้าม import จาก Client Component
 */
export function createAdminClient() {
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  if (isLocalSupabase()) {
    return createClient<Database>(localSupabaseUrl(), LOCAL_SERVICE_KEY, {
      ...options,
      global: { fetch: localFetch },
    });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      'ต้องตั้งค่า SUPABASE_URL (หรือ NEXT_PUBLIC_SUPABASE_URL) และ SUPABASE_SERVICE_ROLE_KEY',
    );
  }
  return createClient<Database>(url, key, options);
}
