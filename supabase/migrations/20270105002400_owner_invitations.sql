-- คำเชิญสร้างโดยผู้ติดตั้งที่มีสิทธิ์ฐานข้อมูลเท่านั้น เก็บแค่ hash ของรหัสสั่งส่ง
create table if not exists public.owner_invitations (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(trim(email))),
  dispatch_hash text unique check (length(dispatch_hash) = 64),
  user_id uuid references auth.users(id) on delete cascade,
  state text not null default 'queued' check (state in ('queued','sending','sent','failed','accepted','revoked')),
  expires_at timestamptz not null default now() + interval '24 hours',
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.owner_invitations enable row level security;
revoke all on public.owner_invitations from public, anon, authenticated;
grant select, insert, update on public.owner_invitations to service_role;
create unique index if not exists owner_one_open_invite on public.owner_invitations(email)
  where state in ('queued','sending','sent');

-- ให้สิทธิ์ครั้งเดียว หลัง API ตรวจ JWT และ AAL2 จาก Supabase แล้ว
create or replace function public.accept_owner_invitation(p_user uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare invitation public.owner_invitations%rowtype;
begin
  select * into invitation from public.owner_invitations
    where user_id = p_user and state = 'sent' and expires_at > now() for update;
  if not found then return false; end if;
  perform 1 from auth.users u join public.profiles p on p.id = u.id
    where u.id = p_user and lower(u.email) = invitation.email
    and u.email_confirmed_at is not null and u.deleted_at is null
    and (u.banned_until is null or u.banned_until <= now()) and p.banned_at is null
    and nullif(u.encrypted_password,'') is not null
    and exists(select 1 from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified' and f.factor_type = 'totp')
    for update of u, p;
  if not found then return false; end if;
  insert into public.user_roles(user_id, role_code) values(p_user,'super_admin') on conflict do nothing;
  update public.owner_invitations set state='accepted',accepted_at=now() where id=invitation.id;
  insert into public.audit_logs(actor_id,action,table_name,record_id,after)
    values(p_user,'owner.invitation.accepted','user_roles',p_user::text,jsonb_build_object('invitation_id',invitation.id,'role','super_admin'));
  return true;
end $$;
revoke all on function public.accept_owner_invitation(uuid) from public,anon,authenticated;
grant execute on function public.accept_owner_invitation(uuid) to service_role;
