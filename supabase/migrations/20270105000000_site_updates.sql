create table public.site_updates (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('restock', 'important', 'update')),
  audience text not null default 'all' check (audience in ('all', 'members')),
  title text not null check (length(btrim(title)) between 1 and 120),
  body text not null default '' check (length(body) <= 500),
  link text check (
    link is null
    or (link like '/%' and link not like '//%')
    or link like 'https://%'
  ),
  product_id uuid references public.products (id) on delete set null,
  source_key text unique,
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean not null default true,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  check (ends_at is null or starts_at is null or ends_at > starts_at),
  check (kind <> 'restock' or source_key is not null)
);
create index site_updates_public_idx
  on public.site_updates (created_at desc)
  where active;

create table public.site_update_reads (
  user_id uuid not null references public.profiles (id) on delete cascade,
  update_id uuid not null references public.site_updates (id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (user_id, update_id)
);

create table public.site_stock_watch (
  variant_id uuid primary key references public.product_variants (id) on delete cascade,
  available boolean not null,
  checked_at timestamptz not null default now()
);

alter table public.site_updates enable row level security;
alter table public.site_update_reads enable row level security;
alter table public.site_stock_watch enable row level security;

create policy "public read" on public.site_updates for select using (
  (active and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now()))
  or public.is_staff()
);
create policy "rbac write" on public.site_updates for all
  using (public.has_permission('content.manage'))
  with check (public.has_permission('content.manage'));
create policy "own read" on public.site_update_reads for select
  using (user_id = (select auth.uid()));
create policy "own insert" on public.site_update_reads for insert
  with check (user_id = (select auth.uid()));
create policy "own update" on public.site_update_reads for update
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
create policy "service only" on public.site_stock_watch for all
  using (auth.role() = 'service_role')
  with check (auth.role() = 'service_role');

revoke all on public.site_updates, public.site_update_reads, public.site_stock_watch
  from anon, authenticated;
grant all on public.site_updates, public.site_update_reads, public.site_stock_watch
  to service_role;

create trigger site_updates_audit
  after insert or update or delete on public.site_updates
  for each row execute function public.audit_row();

-- Seed the watcher so deployment does not announce products that were already in stock.
insert into public.site_stock_watch (variant_id, available)
select vs.variant_id,
       coalesce(vs.available, 0) > 0 and v.active and p.status = 'active'
  from public.variant_stock vs
  join public.product_variants v on v.id = vs.variant_id
  join public.products p on p.id = v.product_id
on conflict (variant_id) do nothing;

create or replace function public.publish_restock_site_updates()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_created integer;
begin
  -- New variants establish a baseline and do not produce a false restock alert.
  insert into public.site_stock_watch (variant_id, available)
  select vs.variant_id,
         coalesce(vs.available, 0) > 0 and v.active and p.status = 'active'
    from public.variant_stock vs
    join public.product_variants v on v.id = vs.variant_id
    join public.products p on p.id = v.product_id
  on conflict (variant_id) do nothing;

  with current_stock as (
    select vs.variant_id,
           (coalesce(vs.available, 0) > 0 and v.active and p.status = 'active') as available,
           p.id as product_id,
           p.name as product_name,
           p.slug as product_slug,
           v.name as variant_name
      from public.variant_stock vs
      join public.product_variants v on v.id = vs.variant_id
      join public.products p on p.id = v.product_id
  ),
  transitioned as (
    update public.site_stock_watch w
       set available = true, checked_at = now()
      from current_stock s
     where w.variant_id = s.variant_id
       and not w.available
       and s.available
    returning w.variant_id
  ),
  resynced as (
    update public.site_stock_watch w
       set available = s.available, checked_at = now()
      from current_stock s
     where w.variant_id = s.variant_id
       and w.available is distinct from s.available
       and not exists (
         select 1 from transitioned t where t.variant_id = w.variant_id
       )
    returning w.variant_id
  ),
  inserted as (
    insert into public.site_updates (
      kind, audience, title, body, link, product_id, source_key, starts_at, ends_at
    )
    select
      'restock',
      'members',
      s.product_name || ' กลับมาพร้อมจำหน่าย',
      'แพ็กเกจ ' || s.variant_name || ' มีสินค้าแล้ว',
      '/products/' || s.product_slug,
      s.product_id,
      'restock:' || s.variant_id::text || ':' || clock_timestamp()::text,
      now(),
      now() + interval '14 days'
    from transitioned t
    join current_stock s on s.variant_id = t.variant_id
    returning id
  )
  select count(*) into v_created from inserted;

  return v_created;
end;
$$;

revoke all on function public.publish_restock_site_updates() from public, anon, authenticated;
grant execute on function public.publish_restock_site_updates() to service_role;
