-- =====================================================================
-- การเชื่อมต่อผู้ให้บริการ (wePAY) ที่เจ้าของร้านตั้งเองในหลังบ้าน /admin/game-topup
--   ชื่อผู้ใช้ + รหัสผ่าน (เข้ารหัส AES-GCM ด้วย INVENTORY_ENCRYPTION_KEY) + รหัสลับ webhook (สุ่มเอง)
--   + IP เซิร์ฟเวอร์ที่ลงทะเบียนกับ wePAY
-- บันทึกแล้ว "ล็อก" ทันที: แก้ไม่ได้จนกว่า super_admin จะปลดล็อก (บันทึกใน audit_log ทุกครั้ง)
-- อ่าน/เขียนผ่าน API เท่านั้น (src/modules/game-topup/wepay.credentials.ts) หน้าเว็บไม่เคยได้รหัสผ่านกลับไป
-- ถ้าตั้ง env WEPAY_USERNAME ไว้ ระบบใช้ env แทน (ตั้งที่เซิร์ฟเวอร์ = ล็อกถาวร)
-- =====================================================================
create table public.provider_credentials (
  provider text primary key check (provider in ('wepay')),
  username text not null,
  password_enc text not null,
  callback_secret_enc text not null,
  server_ip text check (server_ip is null or server_ip ~ '^[0-9a-fA-F:.]{3,45}$'),
  locked boolean not null default true,
  locked_at timestamptz,
  locked_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.provider_credentials enable row level security;
grant select, insert, update on public.provider_credentials to service_role;

-- กันแก้ตอนล็อกอยู่ที่ระดับฐานข้อมูลด้วย (ยกเว้นคำสั่งปลดล็อกที่เปลี่ยนแค่ locked → false)
create function public.provider_credentials_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.locked and new.locked
     and (new.username, new.password_enc, new.callback_secret_enc, new.server_ip)
         is distinct from (old.username, old.password_enc, old.callback_secret_enc, old.server_ip) then
    raise exception 'provider_locked';
  end if;
  if old.locked and not new.locked
     and (new.username, new.password_enc, new.callback_secret_enc, new.server_ip)
         is distinct from (old.username, old.password_enc, old.callback_secret_enc, old.server_ip) then
    raise exception 'provider_locked'; -- ปลดล็อกกับแก้ข้อมูลต้องแยกกัน
  end if;
  return new;
end;
$$;
create trigger provider_credentials_guard before update on public.provider_credentials
for each row execute function public.provider_credentials_guard();
-- บันทึกประวัติ (ใคร ทำอะไร เมื่อไร) โดยตัดรหัสผ่าน/รหัสลับออก ไม่เก็บแม้แบบเข้ารหัส
create function public.provider_credentials_audit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb; v_after jsonb;
begin
  v_before := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) - 'password_enc' - 'callback_secret_enc' end;
  v_after := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) - 'password_enc' - 'callback_secret_enc' end;
  if tg_op = 'UPDATE' then
    v_after := v_after || jsonb_build_object('password_changed', old.password_enc is distinct from new.password_enc);
  end if;
  insert into public.audit_logs (actor_id, action, table_name, record_id, before, after)
  values (coalesce(new.updated_by, old.updated_by), lower(tg_op), tg_table_name, coalesce(new.provider, old.provider), v_before, v_after);
  return coalesce(new, old);
end;
$$;
create trigger provider_credentials_audit after insert or update or delete on public.provider_credentials
for each row execute function public.provider_credentials_audit();
