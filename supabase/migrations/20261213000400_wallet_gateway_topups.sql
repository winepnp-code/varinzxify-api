create table public.wallet_gateway_topups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  amount_satang bigint not null check (amount_satang between 2000 and 10000000),
  method text not null check (method in ('promptpay', 'truemoney')),
  provider_charge_id text unique,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now()
);
create index wallet_gateway_topups_user_created_idx on public.wallet_gateway_topups (user_id, created_at desc);
alter table public.wallet_gateway_topups enable row level security;
grant select, insert, update on public.wallet_gateway_topups to service_role;

-- ล็อกรายการและเพิ่มยอดใน transaction เดียว รองรับ webhook และการตรวจสถานะที่เข้ามาพร้อมกัน
create function public.settle_wallet_gateway_topup(
  p_id uuid, p_charge text, p_amount bigint, p_method text, p_status text
) returns text language plpgsql security definer set search_path = '' as $$
declare v_row public.wallet_gateway_topups%rowtype;
begin
  select * into v_row from public.wallet_gateway_topups where id = p_id for update;
  if not found or p_charge is null
    or v_row.amount_satang is distinct from p_amount
    or v_row.method is distinct from p_method
    or (v_row.provider_charge_id is not null and v_row.provider_charge_id <> p_charge)
    or p_status is null or p_status not in ('pending', 'approved', 'rejected') then
    raise exception 'wallet_gateway_charge_mismatch';
  end if;
  if v_row.status = 'approved' or (v_row.status = 'rejected' and p_status = 'pending') then
    return v_row.status;
  end if;
  update public.wallet_gateway_topups set provider_charge_id = p_charge, status = p_status where id = p_id;
  if p_status = 'approved' then
    perform public.wallet_apply(v_row.user_id, v_row.amount_satang, 'topup', v_row.id, v_row.method, null);
  end if;
  return p_status;
end;
$$;
revoke execute on function public.settle_wallet_gateway_topup(uuid, text, bigint, text, text) from public, anon, authenticated;
grant execute on function public.settle_wallet_gateway_topup(uuid, text, bigint, text, text) to service_role;
