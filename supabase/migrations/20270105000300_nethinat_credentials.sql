-- คีย์ Nethinat สำหรับ API ฝั่งเซิร์ฟเวอร์ เก็บในแถวเดียวและเข้ารหัสก่อนบันทึก
create table public.nethinat_credentials (
  id boolean primary key default true check (id),
  api_key_enc text not null,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);

alter table public.nethinat_credentials enable row level security;
revoke all on public.nethinat_credentials from public, anon, authenticated;
grant select, insert, update on public.nethinat_credentials to service_role;

-- เก็บเหตุการณ์เปลี่ยนคีย์ โดยไม่เก็บค่าคีย์หรือข้อความเข้ารหัสใน audit log
create function public.audit_nethinat_credentials() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.audit_logs (actor_id, action, table_name)
  values (new.updated_by, 'nethinat.credentials.save', 'nethinat_credentials');
  return new;
end;
$$;

create trigger audit_nethinat_credentials after insert or update on public.nethinat_credentials
for each row execute function public.audit_nethinat_credentials();
