create table public.line_sticker_price_checks (
  product_code text primary key check (product_code ~ '^[1-9][0-9]{0,11}$'),
  coins integer check (coins > 0),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'unavailable', 'retry')),
  checked_at timestamptz,
  next_at timestamptz not null default now(),
  lease uuid
);
create index line_sticker_price_checks_due on public.line_sticker_price_checks(next_at, product_code);
alter table public.line_sticker_price_checks enable row level security;
revoke all on public.line_sticker_price_checks from public, anon, authenticated;
grant select, insert, update on public.line_sticker_price_checks to service_role;

create function public.claim_line_sticker_price_checks() returns setof public.line_sticker_price_checks
language sql security definer set search_path = '' as $$
  with due as (
    select product_code from public.line_sticker_price_checks where next_at <= now()
    order by next_at, product_code limit 24 for update skip locked
  )
  update public.line_sticker_price_checks c set next_at = now() + interval '2 minutes', lease = gen_random_uuid()
  from due where c.product_code = due.product_code returning c.*;
$$;
revoke all on function public.claim_line_sticker_price_checks() from public, anon, authenticated;
grant execute on function public.claim_line_sticker_price_checks() to service_role;
