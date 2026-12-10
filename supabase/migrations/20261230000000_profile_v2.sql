-- ข้อมูลส่วนตัวลูกค้า v2: ชื่อผู้ใช้ (ตั้งครั้งเดียว) + ข้อมูลเพิ่ม + ประวัติการแก้ไข + รูปโปรไฟล์
-- ใช้ที่: varinzxify-api/src/modules/users/ (user.service.ts / member.service.ts / profile-history.ts)

-- ---------------------------------------------------------------------
-- คอลัมน์ใหม่ใน profiles
-- ---------------------------------------------------------------------
alter table public.profiles
  add column if not exists username text,
  add column if not exists first_name text,
  add column if not exists last_name text,
  add column if not exists birth_date date,
  add column if not exists gender text,
  add column if not exists line_id text,
  add column if not exists facebook_url text,
  add column if not exists updated_at timestamptz not null default now();

alter table public.profiles
  add constraint profiles_username_format check (username is null or username ~ '^[a-z0-9_]{4,20}$'),
  add constraint profiles_first_name_len check (first_name is null or char_length(first_name) <= 60),
  add constraint profiles_last_name_len check (last_name is null or char_length(last_name) <= 60),
  add constraint profiles_gender_check check (gender is null or gender in ('male', 'female', 'other', 'unspecified')),
  add constraint profiles_line_len check (line_id is null or char_length(line_id) <= 40),
  add constraint profiles_facebook_len check (facebook_url is null or char_length(facebook_url) <= 200);

-- ชื่อผู้ใช้ห้ามซ้ำ (ไม่สนตัวพิมพ์ใหญ่/เล็ก)
create unique index if not exists profiles_username_key on public.profiles (lower(username));

-- คำสงวน: ต้องตรงกับ RESERVED_USERNAMES ใน src/shared/validators/profile.ts
create or replace function public.username_ok(p text) returns boolean
language sql immutable set search_path = '' as $$
  select p is not null and p ~ '^[a-z0-9_]{4,20}$'
     and p not in ('admin', 'administrator', 'root', 'support', 'system', 'staff', 'varinz', 'varinzxify',
                   'official', 'help', 'owner', 'moderator', 'null', 'undefined', 'account', 'login', 'register');
$$;

-- ลูกค้าแก้ชื่อผู้ใช้เองไม่ได้หลังตั้งแล้ว (กันชั้นล่างสุด) — แอดมินแก้ผ่าน API (service role) ได้
create or replace function public.profiles_lock_username() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.username is not null and new.username is distinct from old.username
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'username_locked' using errcode = '42501';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists profiles_lock_username on public.profiles;
create trigger profiles_lock_username before update on public.profiles
  for each row execute function public.profiles_lock_username();

-- สิทธิ์แก้รายช่องของลูกค้าเอง (username / email / ยอดเงิน แก้ผ่าน API เท่านั้น)
grant update (display_name, phone, avatar_path, marketing_consent, first_name, last_name,
              birth_date, gender, line_id, facebook_url) on public.profiles to authenticated;

-- ---------------------------------------------------------------------
-- ประวัติการแก้ไขข้อมูลบัญชี (ใครแก้อะไร จากอะไรเป็นอะไร เมื่อไหร่)
-- รหัสผ่านบันทึกแค่ว่า "เปลี่ยนแล้ว" ไม่เก็บค่าใดๆ
-- ---------------------------------------------------------------------
create table if not exists public.profile_history (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  actor_id uuid references public.profiles (id) on delete set null,
  field text not null,
  old_value text,
  new_value text,
  source text not null check (source in ('self', 'admin', 'system')),
  created_at timestamptz not null default now()
);
create index if not exists profile_history_user_idx on public.profile_history (user_id, created_at desc);

alter table public.profile_history enable row level security;
create policy "own or staff read" on public.profile_history for select
  using (user_id = (select auth.uid()) or public.has_permission('customers.read'));
revoke insert, update, delete on public.profile_history from anon, authenticated;

-- ---------------------------------------------------------------------
-- สมัครสมาชิก: รับชื่อผู้ใช้จาก metadata (ไม่ผ่าน/ซ้ำ = ปล่อยว่างให้ตั้งทีหลัง ไม่ทำให้สมัครล้ม)
-- ---------------------------------------------------------------------
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_username text := lower(trim(new.raw_user_meta_data ->> 'username'));
begin
  if not public.username_ok(v_username)
     or exists (select 1 from public.profiles where lower(username) = v_username) then
    v_username := null;
  end if;
  insert into public.profiles (id, display_name, email, username)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'full_name', split_part(new.email, '@', 1)),
          lower(new.email), v_username);
  insert into public.user_roles (user_id, role_code) values (new.id, 'customer');
  -- สมัครผ่านลิงก์แนะนำเพื่อน: ผูกผู้แนะนำ (ให้ดาวเมื่อชำระคำสั่งซื้อแรก)
  insert into public.referrals (referrer_id, referee_id)
  select p.id, new.id from public.profiles p
   where p.referral_code = upper(new.raw_user_meta_data ->> 'referral_code') and p.id <> new.id;
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- อีเมลใน auth เปลี่ยน (ลูกค้ากดยืนยันอีเมลใหม่แล้ว) → sync เข้า profiles + บันทึกประวัติ
-- ถ้าแอดมินเปลี่ยนผ่าน API จะอัปเดต profiles ก่อน → ค่าตรงกันแล้ว trigger ไม่บันทึกซ้ำ
-- ---------------------------------------------------------------------
create or replace function public.handle_user_email_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_old text;
begin
  select email into v_old from public.profiles where id = new.id;
  if v_old is distinct from lower(new.email) then
    update public.profiles set email = lower(new.email) where id = new.id;
    insert into public.profile_history (user_id, actor_id, field, old_value, new_value, source)
    values (new.id, new.id, 'email', v_old, lower(new.email), 'self');
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_email_changed on auth.users;
create trigger on_auth_user_email_changed after update of email on auth.users
  for each row when (old.email is distinct from new.email)
  execute function public.handle_user_email_change();

-- ---------------------------------------------------------------------
-- รูปโปรไฟล์: bucket สาธารณะ (อัปโหลดผ่าน signed URL ที่ API ออกให้ · path = <user_id>/<uuid>.webp)
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('avatars', 'avatars', true, 1048576, array['image/webp', 'image/png', 'image/jpeg'])
on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- ประวัติสั่งซื้อของลูกค้า กรองตามประเภทสินค้า (แท็บ แอพพรีเมียม / เติมเกม / ฟอนต์ ในหน้าบัญชี)
-- เรียกจาก: order.repository.ts listForUser (service role เท่านั้น — API ส่ง user_id ของผู้เรียกเอง)
-- ---------------------------------------------------------------------
create or replace function public.order_ids_by_kind(p_user_id uuid, p_kind text, p_limit int, p_offset int)
returns table (id uuid, total bigint)
language sql stable security definer set search_path = '' as $$
  with m as (
    select o.id, o.created_at from public.orders o
     where o.user_id = p_user_id
       and exists (select 1 from public.order_items i
                     join public.product_variants v on v.id = i.variant_id
                     join public.products p on p.id = v.product_id
                    where i.order_id = o.id and p.kind::text = p_kind)
  )
  select m.id, count(*) over () as total from m order by m.created_at desc limit p_limit offset p_offset;
$$;
revoke execute on function public.order_ids_by_kind(uuid, text, int, int) from public, anon, authenticated;
