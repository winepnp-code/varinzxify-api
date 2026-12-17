import { readFileSync, type PathLike } from 'node:fs';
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

it('มีสิทธิ์หลังบ้านครบโดยไม่ต้องลง seed.sql และไม่คืนสิทธิ์ที่ร้านถอดออก', async () => {
  const db = await useMemoryDb();
  try {
    const grants = async () =>
      (await db.query(`select role_code, count(*)::int as total
        from public.role_permissions group by role_code order by role_code`)).rows;
    // migration 20270105003000_secretary_role.sql เพิ่มสิทธิ์ wallet.manage (admin/super_admin) และบทบาทเลขา 7 สิทธิ์
    expect(await grants()).toEqual([
      { role_code: 'admin', total: 18 },
      { role_code: 'secretary', total: 7 },
      { role_code: 'staff', total: 6 },
      { role_code: 'super_admin', total: 20 },
    ]);
    expect((await db.query('select * from public.user_roles')).rows).toEqual([]);
    await db.exec(`delete from public.role_permissions
      where role_code = 'admin' and permission_code = 'settings.manage'`);
    const before = await grants();
    await db.exec(
      readFileSync(
        'supabase/migrations/20270105002300_back_office_roles.sql',
        'utf8',
      ),
    );
    expect(await grants()).toEqual(before);
  } finally {
    await db.close();
  }
}, 30_000);
