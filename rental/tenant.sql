-- ติดตั้งในฐานของร้านเช่าแต่ละรายเท่านั้น
create table if not exists public.rental_policy (
 singleton boolean primary key default true check(singleton),
 store_id uuid not null unique, valid_until timestamptz,
 features text[] not null, storage_mb integer not null, staff_limit integer not null, ai_daily integer not null
);
alter table public.rental_policy enable row level security;
revoke all on public.rental_policy from public,anon,authenticated;
grant select,insert,update on public.rental_policy to service_role;

-- ตรวจในฐานด้วย กันการซื้อผ่าน RPC โดยตรง และล็อกตอนนับจำนวนพนักงาน
create or replace function public.rental_enforce() returns trigger language plpgsql security definer set search_path='' as $$
declare p public.rental_policy;
begin
 select * into strict p from public.rental_policy where singleton;
 if tg_table_name='user_roles' then
   if new.role_code='reseller' and not ('reseller'=any(p.features)) then raise exception 'feature_disabled'; end if;
   if new.role_code in ('admin','staff') then
     perform pg_advisory_xact_lock(312910);
     if (select count(distinct user_id) from public.user_roles where role_code in ('admin','staff') and user_id<>new.user_id)>=p.staff_limit
       then raise exception 'staff_quota'; end if;
   end if;
 elsif tg_table_name='order_items' then
   if not ('games'=any(p.features)) and exists(select 1 from public.product_variants v join public.products x on x.id=v.product_id where v.id=new.variant_id and x.kind='game') then raise exception 'feature_disabled'; end if;
 elsif p.valid_until is null or p.valid_until<=now() then raise exception 'orders_paused';
 end if;
 return new;
end $$;
drop trigger if exists rental_roles on public.user_roles;
create trigger rental_roles before insert or update on public.user_roles for each row execute function public.rental_enforce();
drop trigger if exists rental_sales on public.orders;
create trigger rental_sales before insert on public.orders for each row execute function public.rental_enforce();
drop trigger if exists rental_items on public.order_items;
create trigger rental_items before insert on public.order_items for each row execute function public.rental_enforce();
