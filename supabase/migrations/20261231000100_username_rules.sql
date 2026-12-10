-- กติกาชื่อผู้ใช้ v2 — ต้องตรงกับ USERNAME_RULES / RESERVED_USERNAMES / BANNED_USERNAME_PARTS
-- ใน src/shared/validators/profile.ts (หน้าสมัครแสดงกติกาเดียวกันแบบ ✓/✗)
-- ใช้โดย handle_new_user() ตอนสมัคร (ชื่อไม่ผ่าน = ปล่อยว่าง ให้ลูกค้าตั้งทีหลัง ไม่ทำให้สมัครล้ม)
-- ไม่เพิ่ม check constraint บนตาราง → ชื่อเก่าที่ตั้งไปแล้วตามกติกาเดิมยังใช้ได้
create or replace function public.username_ok(p text) returns boolean
language sql immutable set search_path = '' as $$
  select p is not null
     and p ~ '^[a-z][a-z0-9_]{3,19}$'          -- 4–20 ตัว ขึ้นต้นด้วยตัวอักษร
     and p !~ '(_$|__)'                         -- ไม่ลงท้ายด้วย _ และไม่มี __ ติดกัน
     and p not in ('admin', 'administrator', 'root', 'support', 'system', 'staff', 'varinz', 'varinzxify',
                   'official', 'help', 'owner', 'moderator', 'null', 'undefined', 'account', 'login', 'register',
                   'logout', 'signup', 'shop', 'store', 'api', 'www', 'mail', 'security', 'billing', 'payment',
                   'wallet', 'test')
     and p !~ '(admin|varinz|official|support|staff|moderator|system|root)';
$$;
