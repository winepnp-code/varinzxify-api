-- =====================================================================
-- รับรหัสยืนยันจากอีเมล (หน้า /code ของหน้าร้าน · code.<โดเมน>)
--   ลูกค้าเลือกบริการ (Netflix, Disney+, ...) + กรอกอีเมลบัญชีที่ซื้อไป
--   → API ค้นกล่องอีเมลของร้าน (IMAP) หาอีเมลล่าสุดของบริการนั้นภายใน N นาที → ส่งกลับเฉพาะ "รหัส" หรือ "ลิงก์ยืนยัน"
-- โค้ด: src/modules/mail-codes/ (README.md)
-- =====================================================================

-- กล่องอีเมลของร้าน (แถวเดียว) — ตั้งในหลังบ้าน /admin/mail-codes · รหัสผ่านเข้ารหัส AES-GCM ด้วย INVENTORY_ENCRYPTION_KEY
-- บันทึกแล้ว "ล็อก" ทันที แก้ไม่ได้จนกว่า super_admin จะปลดล็อก (แบบเดียวกับ provider_credentials ของ wePAY)
create table public.mail_inbox (
  id text primary key default 'main' check (id = 'main'),
  host text not null check (host ~ '^[A-Za-z0-9.-]{3,253}$'),
  port integer not null default 993 check (port between 1 and 65535),
  secure boolean not null default true,
  username text not null,
  password_enc text not null,
  mailbox text not null default 'INBOX',
  locked boolean not null default true,
  locked_at timestamptz,
  locked_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.mail_inbox enable row level security;
grant select, insert, update on public.mail_inbox to service_role;

-- กันแก้ตอนล็อกที่ระดับฐานข้อมูล (ปลดล็อกได้อย่างเดียว ห้ามแก้ข้อมูลพร้อมกัน)
create function public.mail_inbox_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.locked
     and (new.host, new.port, new.secure, new.username, new.password_enc, new.mailbox)
         is distinct from (old.host, old.port, old.secure, old.username, old.password_enc, old.mailbox) then
    raise exception 'mail_inbox_locked';
  end if;
  return new;
end;
$$;
create trigger mail_inbox_guard before update on public.mail_inbox
for each row execute function public.mail_inbox_guard();

-- ประวัติการแก้ (ตัดรหัสผ่านออก)
create function public.mail_inbox_audit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb; v_after jsonb;
begin
  v_before := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) - 'password_enc' end;
  v_after := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) - 'password_enc' end;
  if tg_op = 'UPDATE' then
    v_after := v_after || jsonb_build_object('password_changed', old.password_enc is distinct from new.password_enc);
  end if;
  insert into public.audit_logs (actor_id, action, table_name, record_id, before, after)
  values (coalesce(new.updated_by, old.updated_by), lower(tg_op), tg_table_name, coalesce(new.id, old.id), v_before, v_after);
  return coalesce(new, old);
end;
$$;
create trigger mail_inbox_audit after insert or update or delete on public.mail_inbox
for each row execute function public.mail_inbox_audit();

-- บันทึกทุกการค้นรหัส (ใคร อีเมลไหน บริการไหน ผลอะไร) ไว้ตรวจการใช้ผิด — ไม่เก็บรหัสที่ได้
create table public.mail_code_lookups (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete set null,
  email text not null,
  service text not null,
  result text not null check (result in ('found', 'not_found', 'denied', 'error')),
  ip text,
  created_at timestamptz not null default now()
);
create index mail_code_lookups_time_idx on public.mail_code_lookups (created_at desc);
create index mail_code_lookups_email_idx on public.mail_code_lookups (email, created_at desc);
alter table public.mail_code_lookups enable row level security;
grant select, insert on public.mail_code_lookups to service_role;
grant usage on sequence public.mail_code_lookups_id_seq to service_role;

-- ค่าตั้ง (สาธารณะ: หน้า /code ต้องรู้ว่าเปิดไหม บริการไหนเปิด) แก้ที่ /admin/settings/mail_codes
insert into public.store_settings (key, value, is_public) values
  ('mail_codes', '{
    "enabled": false,
    "public_access": false,
    "window_minutes": 15,
    "email_domains": "",
    "netflix": true,
    "disney_plus": true,
    "trueid": true,
    "chatgpt": true,
    "hbo_max": true,
    "prime_video": true
  }'::jsonb, true)
on conflict (key) do nothing;
