-- สมาชิก: อีเมลในโปรไฟล์ (ค้นหา/แสดงในหลังบ้าน), การระงับบัญชี, กระเป๋าเงิน (เติมเงินด้วยสลิป → ใช้ซื้อสินค้า)

-- ---------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------
alter table public.profiles
  add column if not exists email text,
  add column if not exists balance_satang bigint not null default 0 check (balance_satang >= 0),
  add column if not exists banned_at timestamptz,
  add column if not exists ban_reason text;

update public.profiles p set email = lower(u.email) from auth.users u where u.id = p.id and p.email is null;
create index if not exists profiles_email_idx on public.profiles (email);

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name, email)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'full_name', split_part(new.email, '@', 1)),
          lower(new.email));
  insert into public.user_roles (user_id, role_code) values (new.id, 'customer');
  -- สมัครผ่านลิงก์แนะนำเพื่อน: ผูกผู้แนะนำ (ให้ดาวเมื่อชำระคำสั่งซื้อแรก)
  insert into public.referrals (referrer_id, referee_id)
  select p.id, new.id from public.profiles p
   where p.referral_code = upper(new.raw_user_meta_data ->> 'referral_code') and p.id <> new.id;
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- wallet
-- ---------------------------------------------------------------------
create table if not exists public.wallet_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  delta_satang bigint not null check (delta_satang <> 0),
  balance_after bigint not null,
  reason text not null check (reason in ('topup', 'purchase', 'refund', 'adjust')),
  ref_id uuid,
  note text,
  actor_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists wallet_tx_user_idx on public.wallet_transactions (user_id, created_at desc);
-- หักเงินซื้อสินค้าได้ครั้งเดียวต่อคำสั่งซื้อ
create unique index if not exists wallet_tx_purchase_once on public.wallet_transactions (ref_id) where reason = 'purchase';

create table if not exists public.wallet_topups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  amount_satang bigint not null check (amount_satang between 2000 and 10000000),
  storage_path text not null unique,
  status public.slip_status not null default 'pending',
  note text,
  reviewed_by uuid references public.profiles (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists wallet_topups_status_idx on public.wallet_topups (status, created_at);

alter table public.wallet_transactions enable row level security;
alter table public.wallet_topups enable row level security;
create policy "own read" on public.wallet_transactions for select using (user_id = (select auth.uid()));
create policy "own read" on public.wallet_topups for select using (user_id = (select auth.uid()));

/** เปลี่ยนยอดเงิน + บันทึกประวัติ (ล็อกแถว, ห้ามติดลบ) */
create or replace function public.wallet_apply(
  p_user uuid, p_delta bigint, p_reason text, p_ref uuid default null, p_note text default null, p_actor uuid default null
) returns bigint language plpgsql security definer set search_path = '' as $$
declare v_balance bigint;
begin
  select balance_satang into v_balance from public.profiles where id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;
  if v_balance + p_delta < 0 then raise exception 'insufficient_balance'; end if;
  update public.profiles set balance_satang = v_balance + p_delta where id = p_user;
  insert into public.wallet_transactions (user_id, delta_satang, balance_after, reason, ref_id, note, actor_id)
  values (p_user, p_delta, v_balance + p_delta, p_reason, p_ref, p_note, p_actor);
  return v_balance + p_delta;
end;
$$;

/** ชำระคำสั่งซื้อด้วยยอดเงิน: หักเงิน → mark_order_paid (transaction เดียว) */
create or replace function public.pay_order_with_wallet(p_order uuid, p_user uuid, p_payment uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype;
begin
  select * into v_order from public.orders where id = p_order for update;
  if not found or v_order.user_id is distinct from p_user then raise exception 'order_not_found'; end if;
  if v_order.status <> 'pending' then return false; end if;
  perform public.wallet_apply(p_user, -v_order.amount_satang, 'purchase', p_order, v_order.order_no, null);
  return public.mark_order_paid(p_order, p_payment, v_order.amount_satang);
end;
$$;

/** แอดมินตรวจรายการเติมเงิน */
create or replace function public.review_topup(p_id uuid, p_approve boolean, p_actor uuid, p_note text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_t public.wallet_topups%rowtype;
begin
  select * into v_t from public.wallet_topups where id = p_id for update;
  if not found then raise exception 'topup_not_found'; end if;
  if v_t.status <> 'pending' then return false; end if;
  update public.wallet_topups
     set status = case when p_approve then 'approved'::public.slip_status else 'rejected'::public.slip_status end,
         reviewed_by = p_actor, reviewed_at = now(), note = p_note
   where id = p_id;
  if p_approve then
    perform public.wallet_apply(v_t.user_id, v_t.amount_satang, 'topup', v_t.id, p_note, p_actor);
  end if;
  return true;
end;
$$;

revoke execute on function public.wallet_apply(uuid, bigint, text, uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.pay_order_with_wallet(uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.review_topup(uuid, boolean, uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- permission ใหม่: จัดการสมาชิก (แก้ข้อมูล รหัสผ่าน ระงับบัญชี ปรับยอดเงิน)
-- ---------------------------------------------------------------------
insert into public.permissions (code, description)
select 'customers.manage', 'จัดการสมาชิก: แก้ข้อมูล รหัสผ่าน ระงับบัญชี ยอดเงิน'
 where exists (select 1 from public.roles)
on conflict (code) do nothing;
insert into public.role_permissions (role_code, permission_code)
select r, 'customers.manage' from unnest(array['super_admin', 'admin']) r
 where exists (select 1 from public.roles where code = r)
   and exists (select 1 from public.permissions where code = 'customers.manage')
on conflict do nothing;
