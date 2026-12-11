alter table public.wallet_topups
  add column fee_bps integer not null default 0 check (fee_bps between 0 and 10000),
  add column fee_satang bigint not null default 0 check (fee_satang >= 0 and fee_satang < amount_satang),
  add column trans_ref text,
  add column verified_at timestamptz,
  add column review_reason text,
  add column checked_at timestamptz,
  add column receiver_accounts text[] not null default '{}',
  add column request_id uuid,
  add constraint wallet_topups_request_key unique (user_id, request_id);

alter table public.wallet_gateway_topups
  drop constraint wallet_gateway_topups_status_check,
  add constraint wallet_gateway_topups_status_check check (status in ('pending', 'approved', 'rejected', 'expired', 'reconcile')),
  add column provider text not null default 'omise',
  add column fee_bps integer not null default 0 check (fee_bps between 0 and 10000),
  add column fee_satang bigint not null default 0 check (fee_satang >= 0 and fee_satang < amount_satang),
  add column request_id uuid,
  add constraint wallet_gateway_topups_request_key unique (user_id, request_id),
  add column expires_at timestamptz,
  add column qr_url text,
  add column receiver_name text,
  add column external_ref text,
  add column verified_amount_satang bigint,
  add column review_reason text,
  add column checked_at timestamptz,
  add column reviewed_at timestamptz,
  add column reviewed_by uuid references public.profiles(id) on delete set null,
  add column review_note text;

create unique index wallet_topup_ledger_once on public.wallet_transactions(ref_id) where reason = 'topup' and ref_id is not null;
create index wallet_credit_qr_worker on public.wallet_gateway_topups(checked_at, created_at)
  where provider in ('feelfreepay', 'feelfreepay_sandbox') and status in ('pending', 'expired');

create table public.bank_transfer_references (
  ref text primary key,
  source_id uuid not null
);
alter table public.bank_transfer_references enable row level security;
insert into public.bank_transfer_references (ref, source_id)
select upper(btrim(trans_ref)), id from public.payment_slips where nullif(btrim(trans_ref), '') is not null
on conflict do nothing;

create function public.register_bank_transfer_ref() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if nullif(btrim(new.trans_ref), '') is null then return new; end if;
  insert into public.bank_transfer_references(ref, source_id) values (upper(btrim(new.trans_ref)), new.id)
    on conflict do nothing;
  if not exists (select 1 from public.bank_transfer_references
      where ref = upper(btrim(new.trans_ref)) and source_id = new.id) then
    raise unique_violation using message = 'duplicate_bank_transfer';
  end if;
  return new;
end;
$$;

create trigger wallet_credit_bank_ref before insert or update of trans_ref on public.wallet_topups
  for each row execute function public.register_bank_transfer_ref();
create trigger order_slip_bank_ref before insert or update of trans_ref on public.payment_slips
  for each row execute function public.register_bank_transfer_ref();

create function public.review_credit_topup(p_id uuid, p_approve boolean, p_actor uuid, p_note text,
  p_trans_ref text, p_verified_at timestamptz) returns boolean
language plpgsql security definer set search_path = '' as $$
declare r public.wallet_topups%rowtype;
begin
  select * into r from public.wallet_topups where id = p_id for update;
  if not found then raise exception 'topup_not_found'; end if;
  if r.status <> 'pending' then return false; end if;
  if p_approve and r.storage_path is not null then
    if p_trans_ref is null or p_verified_at is null or p_verified_at > now() + interval '5 minutes'
      or p_verified_at < r.created_at - interval '24 hours' then raise exception 'invalid_bank_transfer_evidence'; end if;
    update public.wallet_topups set trans_ref = upper(btrim(p_trans_ref)), verified_at = p_verified_at where id = p_id;
  end if;
  update public.wallet_topups set
    status = case when p_approve then 'approved'::public.slip_status else 'rejected'::public.slip_status end,
    reviewed_by = p_actor, reviewed_at = now(), note = p_note
    where id = p_id;
  if p_approve then perform public.wallet_apply(r.user_id, r.amount_satang - r.fee_satang, 'topup', r.id, p_note, p_actor); end if;
  return true;
end;
$$;

create function public.settle_credit_qr(p_id uuid, p_reference text, p_external text, p_amount bigint,
  p_paid_at timestamptz, p_issue text) returns text
language plpgsql security definer set search_path = '' as $$
declare r public.wallet_gateway_topups%rowtype; next_status text; issue text := p_issue;
begin
  select * into r from public.wallet_gateway_topups where id = p_id for update;
  if not found or r.provider not in ('feelfreepay','feelfreepay_sandbox') or r.provider_charge_id is distinct from p_reference then
    raise exception 'wallet_gateway_charge_mismatch';
  end if;
  if r.status in ('approved','reconcile','rejected') then return r.status; end if;
  if p_amount is distinct from r.amount_satang then issue := 'amount_mismatch';
  elsif p_paid_at is null and now() >= r.expires_at then issue := 'payment_time_unknown';
  elsif p_paid_at >= r.expires_at then issue := 'late_payment';
  end if;
  next_status := case when issue is null then 'approved' else 'reconcile' end;
  update public.wallet_gateway_topups set status = next_status, external_ref = p_external,
    verified_amount_satang = p_amount, review_reason = issue, checked_at = now() where id = p_id;
  if next_status = 'approved' then
    perform public.wallet_apply(r.user_id, r.amount_satang - r.fee_satang, 'topup', r.id, 'promptpay', null);
  end if;
  return next_status;
end;
$$;

revoke execute on function public.review_credit_topup(uuid,boolean,uuid,text,text,timestamptz),
  public.settle_credit_qr(uuid,text,text,bigint,timestamptz,text) from public, anon, authenticated;
grant execute on function public.review_credit_topup(uuid,boolean,uuid,text,text,timestamptz),
  public.settle_credit_qr(uuid,text,text,bigint,timestamptz,text) to service_role;

create function public.credit_wallet_demo_gift(p_user uuid, p_hash text, p_amount bigint, p_bps integer, p_fee bigint)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  insert into public.wallet_topups(user_id,gift_hash,amount_satang,fee_bps,fee_satang,status,reviewed_at,note)
  values (p_user,p_hash,p_amount,p_bps,p_fee,'approved',now(),'TrueMoney demo') returning id into v_id;
  perform public.wallet_apply(p_user,p_amount-p_fee,'topup',v_id,'TrueMoney demo',null);
  return v_id;
end;
$$;
revoke execute on function public.credit_wallet_demo_gift(uuid,text,bigint,integer,bigint) from public, anon, authenticated;
grant execute on function public.credit_wallet_demo_gift(uuid,text,bigint,integer,bigint) to service_role;

create or replace function public.settle_wallet_gateway_topup(
  p_id uuid, p_charge text, p_amount bigint, p_method text, p_status text
) returns text language plpgsql security definer set search_path = '' as $$
declare r public.wallet_gateway_topups%rowtype;
begin
  select * into r from public.wallet_gateway_topups where id = p_id for update;
  if not found or r.provider <> 'omise' or p_charge is null or r.method is distinct from p_method
    or (r.provider_charge_id is not null and r.provider_charge_id <> p_charge)
    or p_status is null or p_status not in ('pending', 'approved', 'rejected') then raise exception 'wallet_gateway_charge_mismatch'; end if;
  if r.status in ('approved','reconcile') or (r.status in ('rejected','expired') and p_status = 'pending') then return r.status; end if;
  if r.amount_satang is distinct from p_amount then
    if p_status <> 'approved' then raise exception 'wallet_gateway_charge_mismatch'; end if;
    update public.wallet_gateway_topups set status = 'reconcile', provider_charge_id = p_charge,
      verified_amount_satang = p_amount, review_reason = 'amount_mismatch' where id = p_id;
    return 'reconcile';
  end if;
  if p_status = 'approved' and r.expires_at is not null and r.expires_at <= now() then
    update public.wallet_gateway_topups set status = 'reconcile', provider_charge_id = p_charge,
      verified_amount_satang = p_amount, review_reason = 'payment_time_unknown' where id = p_id;
    return 'reconcile';
  end if;
  update public.wallet_gateway_topups set provider_charge_id = p_charge, status = p_status where id = p_id;
  if p_status = 'approved' then perform public.wallet_apply(r.user_id, r.amount_satang-r.fee_satang, 'topup', r.id, r.method, null); end if;
  return p_status;
end;
$$;
