-- ติดตั้งใน Supabase ของศูนย์เช่าเท่านั้น หลัง migrations ของระบบสมาชิก
create table public.rental_plans (
  code text primary key check (code in ('starter','pro','business')),
  monthly_satang integer check(monthly_satang between 2000 and 10000000),
  storage_mb integer not null default 500 check(storage_mb > 0),
  staff_limit integer not null default 1 check(staff_limit >= 0),
  ai_daily integer not null default 0 check(ai_daily >= 0),
  theme_satang integer not null default 0 check(theme_satang between 0 and 10000000),
  check(coalesce(monthly_satang,0)+theme_satang<=10000000),
  features text[] not null default '{}', enabled boolean not null default false,
  check(not enabled or monthly_satang is not null)
);
insert into public.rental_plans(code,features) values
 ('starter','{}'),('pro','{games,line,premium,ai}'),('business','{games,line,premium,ai,reseller,reports}');
create table public.rental_accounts (
  owner_id uuid primary key references auth.users(id), balance_satang bigint not null default 0 check(balance_satang >= 0)
);
create table public.rental_stores (
  id uuid primary key default gen_random_uuid(), owner_id uuid not null references public.rental_accounts,
  slug text not null check(slug ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$'),
  plan text not null references public.rental_plans, branding jsonb not null,
  status text not null default 'reserved' check(status in ('reserved','cancelled','provisioning','active','grace','suspended','failed')),
  auto_renew boolean not null default false, paid_until timestamptz, support_until timestamptz,
  created_at timestamptz not null default now(), lease_until timestamptz,
  checkpoint jsonb not null default '{}', last_error text, last_sync timestamptz
);
create unique index rental_live_slug on public.rental_stores(slug) where status <> 'cancelled';
create table public.rental_bills(
  id uuid primary key default gen_random_uuid(), owner_id uuid not null references public.rental_accounts,
  kind text not null check(kind in ('start','renew','credit')), store_id uuid references public.rental_stores,
  request_id uuid, due_at timestamptz not null default now(),
  amount_satang integer not null check(amount_satang between 2000 and 10000000),
  state text not null default 'open' check(state in ('open','paid','expired','review')),
  created_at timestamptz not null default now(), paid_at timestamptz,
  unique(owner_id,request_id), check((kind='credit')=(store_id is null))
);
create unique index rental_period on public.rental_bills(store_id,due_at) where kind='renew';
create table public.rental_payments(
  reference text primary key check(reference ~ '^7[0-9]{14}$'), bill_id uuid not null references public.rental_bills,
  created_at timestamptz not null default now(), qr_url text, provider_id text unique,
  checked_at timestamptz, check_after timestamptz not null default now()
);
create table public.rental_ledger(
  bill_id uuid primary key references public.rental_bills, owner_id uuid not null references public.rental_accounts,
  delta_satang integer not null, created_at timestamptz not null default now()
);
create table public.rental_events(
  id bigint generated always as identity primary key, actor_id uuid, store_id uuid references public.rental_stores,
  action text not null, detail jsonb not null default '{}', created_at timestamptz not null default now()
);
create table public.rental_notices(
  bill_id uuid references public.rental_bills, days integer, sent_at timestamptz,
  retry_at timestamptz not null default now(), primary key(bill_id,days)
);
-- ทุกคำขอผ่าน API ศูนย์เช่า ตรวจผู้ใช้จาก JWT และตรวจเจ้าของบิลในฐานข้อมูลอีกครั้ง
do $$ declare t text; begin
  foreach t in array array['rental_plans','rental_accounts','rental_stores','rental_bills','rental_payments','rental_ledger','rental_events','rental_notices'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated',t);
    execute format('grant select,insert,update on public.%I to service_role',t);
  end loop;
end $$;

create function public.rental_order(p_owner uuid,p_request uuid,p_slug text,p_plan text,p_brand jsonb,p_credit int)
returns uuid language plpgsql set search_path='' as $$
declare b public.rental_bills; s uuid; price int;
begin
  insert into public.rental_accounts(owner_id) values(p_owner) on conflict do nothing;
  perform 1 from public.rental_accounts where owner_id=p_owner for update;
  select * into b from public.rental_bills where owner_id=p_owner and request_id=p_request;
  if found then
    if (b.kind='credit' and p_credit=b.amount_satang) or (b.kind='start' and exists(select 1 from public.rental_stores where id=b.store_id and slug=p_slug and plan=p_plan and branding=p_brand)) then return b.id; end if;
    raise exception 'request_conflict';
  end if;
  if p_credit is null then
    if (select count(*) from public.rental_stores where owner_id=p_owner and status='reserved')>=3 then raise exception 'reservation_limit'; end if;
    if p_slug in ('varinzxify','rent','manage','admin','www','api','mail','smtp','code','support','status','auth','cdn','ns1','ns2','dev','staging','test','vizmi') or p_slug like 'api-%' then raise exception 'reserved_name'; end if;
    select monthly_satang+case when p_brand->>'theme'='studio' then theme_satang else 0 end into price from public.rental_plans where code=p_plan and enabled;
    if price is null then raise exception 'plan_invalid'; end if;
    insert into public.rental_stores(owner_id,slug,plan,branding) values(p_owner,p_slug,p_plan,p_brand) returning id into s;
  else
    if (select count(*) from public.rental_bills where owner_id=p_owner and state='open' and kind='credit')>=5 then raise exception 'credit_limit'; end if;
    price:=p_credit;
  end if;
  insert into public.rental_bills(owner_id,kind,store_id,amount_satang,request_id)
    values(p_owner,case when s is null then 'credit' else 'start' end,s,price,p_request) returning * into b;
  return b.id;
end $$;

-- ยืนยันเงินที่ตรวจจาก FeelFreePay แล้ว หรือหักเครดิตที่เจ้าของยินยอม ภายในธุรกรรมเดียว
create function public.rental_settle(p_bill uuid,p_reference text,p_external text,p_amount int)
returns boolean language plpgsql set search_path='' as $$
declare b public.rental_bills; s public.rental_stores; delta int := 0;
begin
  select * into b from public.rental_bills where id=p_bill for update;
  if not found or b.amount_satang<>p_amount or p_amount is null then return false; end if;
  if p_reference is not null then
    if nullif(p_external,'') is null then return false; end if;
    update public.rental_payments set provider_id=p_external,checked_at=now()
      where reference=p_reference and bill_id=b.id and provider_id is null;
    if not found then return false; end if;
    if b.state <> 'open' or (b.kind='start' and b.created_at + interval '30 minutes' < now()) then
      insert into public.rental_events(store_id,action,detail) values(b.store_id,'payment.review',jsonb_build_object('bill',b.id,'reference',p_reference));
      if b.state='open' then
        update public.rental_bills set state='review' where id=b.id;
        update public.rental_stores set status='cancelled' where id=b.store_id and status='reserved';
      end if;
      return false;
    end if;
    if b.kind='credit' then delta:=p_amount; end if;
  elsif b.kind<>'renew' or b.state<>'open' or b.due_at>now() then return false;
  else delta:=-p_amount; end if;
  if b.store_id is not null then
    select * into strict s from public.rental_stores where id=b.store_id and owner_id=b.owner_id for update;
    if p_reference is null and (not s.auto_renew or exists(select 1 from public.rental_payments where bill_id=b.id and created_at>now()-interval '30 minutes')) then return false; end if;
  end if;
  if delta<>0 then
    update public.rental_accounts set balance_satang=balance_satang+delta where owner_id=b.owner_id and balance_satang+delta>=0;
    if not found then return false; end if;
    insert into public.rental_ledger(bill_id,owner_id,delta_satang) values(b.id,b.owner_id,delta);
  end if;
  if b.kind='start' then
    update public.rental_stores set status='provisioning' where id=s.id and status='reserved';
    if not found then raise exception 'invalid_reservation'; end if;
  elsif b.kind='renew' then
    update public.rental_stores set paid_until=(case when paid_until+interval '3 days' < now() then now() else paid_until end)+interval '1 month',
      status='active',last_sync=null where id=s.id and paid_until=b.due_at;
    if not found then raise exception 'invalid_period'; end if;
  end if;
  update public.rental_bills set state='paid',paid_at=now() where id=b.id;
  insert into public.rental_events(store_id,action,detail) values(b.store_id,'payment.'||b.kind,jsonb_build_object('bill',b.id,'amount_satang',p_amount,'credit_delta',delta));
  return true;
end $$;

create function public.rental_cycle() returns void language plpgsql set search_path='' as $$
declare b public.rental_bills;
begin
  if not pg_try_advisory_xact_lock(19602148) then return; end if;
  update public.rental_bills set state='expired' where kind='credit' and state='open' and created_at<=now()-interval '24 hours'
    and not exists(select 1 from public.rental_payments p where p.bill_id=rental_bills.id and p.created_at>now()-interval '30 minutes');
  update public.rental_payments set qr_url=null where qr_url is not null and (provider_id is not null or created_at<=now()-interval '30 minutes');
  with expired as (
    update public.rental_bills set state='expired' where kind='start' and state='open' and created_at<=now()-interval '30 minutes' returning store_id
  ) update public.rental_stores set status='cancelled' where id in(select store_id from expired) and status='reserved';
  insert into public.rental_bills(owner_id,store_id,kind,amount_satang,due_at)
    select s.owner_id,s.id,'renew',p.monthly_satang+case when s.branding->>'theme'='studio' then p.theme_satang else 0 end,s.paid_until from public.rental_stores s
      join public.rental_plans p on p.code=s.plan
      where s.status in ('active','grace','suspended') and s.paid_until <= now()+interval '7 days' and p.monthly_satang is not null
    on conflict do nothing;
  for b in select i.* from public.rental_bills i join public.rental_stores s on i.store_id=s.id
    where i.kind='renew' and i.state='open' and i.due_at<=now() and s.auto_renew order by i.due_at,i.id loop
      perform public.rental_settle(b.id,null,null,b.amount_satang);
  end loop;
  update public.rental_stores set status=case when paid_until+interval '3 days'<=now() then 'suspended' else 'grace' end,last_sync=null
    where status in ('active','grace') and paid_until<=now() and (status='active' or paid_until+interval '3 days'<=now());
  insert into public.rental_notices(bill_id,days)
    select id,case when due_at<=now() then 0 when due_at<=now()+interval '3 days' then 3 else 7 end
    from public.rental_bills where kind='renew' and state='open' on conflict do nothing;
end $$;
revoke all on function public.rental_order(uuid,uuid,text,text,jsonb,int),public.rental_settle(uuid,text,text,int),public.rental_cycle() from public,anon,authenticated;
grant execute on function public.rental_order(uuid,uuid,text,text,jsonb,int),public.rental_settle(uuid,text,text,int),public.rental_cycle() to service_role;

-- ล็อกบิลก่อนออก QR ป้องกันการหักเครดิตและการออก QR ซ้อนกัน
create function public.rental_qr(p_owner uuid,p_bill uuid,p_ref text)
returns text language plpgsql set search_path='' as $$
declare b public.rental_bills; ref text;
begin
  select * into b from public.rental_bills where id=p_bill and owner_id=p_owner and state='open' for update;
  if not found or (b.kind='start' and b.created_at<=now()-interval '30 minutes') then return null; end if;
  select reference into ref from public.rental_payments where bill_id=b.id and created_at>now()-interval '30 minutes' order by created_at desc limit 1;
  if found then return ref; end if;
  insert into public.rental_payments(reference,bill_id) values(p_ref,b.id);
  return p_ref;
end $$;
create function public.rental_claim() returns setof public.rental_stores language sql set search_path='' as $$
  update public.rental_stores set lease_until=now()+interval '10 minutes'
  where id = (select id from public.rental_stores where status in ('provisioning','active','grace','suspended')
    and coalesce(lease_until,'-infinity')<now()
    and (last_sync is null or last_sync<now()-interval '5 minutes')
    order by last_sync nulls first,created_at limit 1 for update skip locked)
  returning *;
$$;
-- เริ่มนับอายุเช่าเมื่อร้านพร้อม เปิดใช้งานซ้ำได้โดยไม่เพิ่มอายุอีก
create function public.rental_ready(p_store uuid,p_lease timestamptz) returns boolean language plpgsql set search_path='' as $$
begin
  update public.rental_stores set status=case when status='provisioning' then 'active' else status end,
    paid_until=coalesce(paid_until,now()+interval '1 month'), last_sync=now(),lease_until=null,last_error=null
    where id=p_store and lease_until=p_lease;
  return found;
end $$;
revoke all on function public.rental_qr(uuid,uuid,text),public.rental_claim(),public.rental_ready(uuid,timestamptz) from public,anon,authenticated;
grant execute on function public.rental_qr(uuid,uuid,text),public.rental_claim(),public.rental_ready(uuid,timestamptz) to service_role;

-- สิทธิ์ช่วยเหลือเปิดทีละร้าน อ่านเฉพาะผลตรวจระบบ ไม่ให้ token หรือสิทธิ์พนักงานร้าน
create function public.rental_access(p_actor uuid,p_store uuid,p_action text)
returns jsonb language plpgsql set search_path='' as $$
declare s public.rental_stores; result jsonb:='{}';
begin
  select * into s from public.rental_stores where id=p_store and status<>'cancelled' for update;
  if not found then return null; end if;
  if p_action='support.read' then
    if s.support_until is null or s.support_until<=now() then return null; end if;
    result:=jsonb_build_object('stage',s.checkpoint->>'stage','error',s.last_error,'checked',s.last_sync,'health',s.checkpoint->'health');
  elsif p_action='retry' then
    if s.status<>'failed' or s.lease_until>now() then return null; end if;
    update public.rental_stores set status='provisioning',last_sync=null,checkpoint=checkpoint-'attempts' where id=p_store;
  elsif s.owner_id<>p_actor then return null;
  elsif p_action in ('support.allow','support.stop') then
    update public.rental_stores set support_until=case when p_action='support.allow' then now()+interval '1 hour' end where id=p_store;
  elsif p_action in ('auto.on','auto.off') then
    update public.rental_stores set auto_renew=p_action='auto.on' where id=p_store;
  else return null;
  end if;
  insert into public.rental_events(actor_id,store_id,action) values(p_actor,p_store,p_action);
  return result;
end $$;
revoke all on function public.rental_access(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.rental_access(uuid,uuid,text) to service_role;
create index rental_payment_poll on public.rental_payments(check_after) where provider_id is null;
create table public.rental_worker(id boolean primary key default true check(id), seen_at timestamptz not null);
alter table public.rental_worker enable row level security;
revoke all on public.rental_worker from public,anon,authenticated;
grant select,insert,update on public.rental_worker to service_role;

create function public.rental_price(p_actor uuid,p_values jsonb) returns void language plpgsql set search_path='' as $$
declare p public.rental_plans;
begin
  p:=jsonb_populate_record(null::public.rental_plans,p_values);
  update public.rental_plans set monthly_satang=p.monthly_satang,theme_satang=p.theme_satang,enabled=p.enabled,
    storage_mb=p.storage_mb,staff_limit=p.staff_limit,ai_daily=p.ai_daily where code=p.code;
  if not found then raise exception 'plan_invalid'; end if;
  insert into public.rental_events(actor_id,action,detail) values(p_actor,'plan.update',p_values);
end $$;
revoke all on function public.rental_price(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.rental_price(uuid,jsonb) to service_role;

-- รายได้ค่าเช่าเฉพาะบิลร้านที่ชำระแล้ว ไม่รวมบิลเติมเครดิตซึ่งจะนับซ้ำ
create function public.rental_revenue() returns bigint language sql stable set search_path='' as $$
 select coalesce(sum(amount_satang),0) from public.rental_bills where state='paid' and kind in ('start','renew')
 and paid_at>=date_trunc('month',now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok';
$$;
revoke all on function public.rental_revenue() from public,anon,authenticated;
grant execute on function public.rental_revenue() to service_role;
