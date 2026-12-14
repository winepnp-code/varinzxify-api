import type { PathLike } from 'node:fs';
import { basename } from 'node:path';

import { expect, it, vi } from 'vitest';

import { useMemoryDb } from './local-database';

// จำลองการลงเฉพาะ migrations บน Supabase จริง ไม่ให้บทบาทจาก seed.sql กลบข้อผิดพลาดตอนสมัคร
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: (path: PathLike) =>
      basename(String(path)) !== 'seed.sql' && fs.existsSync(path),
  };
});

it('สร้างโปรไฟล์ OAuth พร้อมบทบาทลูกค้าได้โดยไม่มี seed.sql', async () => {
  vi.stubEnv('LOCAL_ADMIN_EMAIL', '');
  try {
    const db = await useMemoryDb();
    try {
      await db.query(
        `insert into auth.users (email, raw_user_meta_data)
         values ('oauth@test.local', '{"full_name":"OAuth Test"}')`,
      );
      const result = await db.query(
        `select p.display_name, p.username, r.role_code
           from public.profiles p join public.user_roles r on p.id = r.user_id
          where p.email = 'oauth@test.local'`,
      );
      expect(result.rows).toEqual([
        { display_name: 'OAuth Test', username: null, role_code: 'customer' },
      ]);
    } finally {
      await db.close();
    }
  } finally {
    vi.unstubAllEnvs();
  }
}, 30_000);
