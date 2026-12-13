alter table public.line_sticker_price_checks
  add column name text,
  add column reason text check (reason in ('not_found', 'region_locked', 'provider_retry'));

update public.line_sticker_price_checks c set name = p.name
  from public.line_sticker_catalog p where p.product_code = c.product_code;

-- การตรวจเองและ cron ใช้ lease เดียวกัน จำกัดการตรวจซ้ำรายรหัส
create function public.claim_line_sticker_price_check(p_code text)
returns setof public.line_sticker_price_checks
language sql security definer set search_path = '' as $$
  with candidate as (
    select product_code from public.line_sticker_price_checks
     where product_code = p_code
       and (lease is null or next_at <= now())
       and (checked_at is null or checked_at <= now() - interval '30 seconds')
     for update skip locked
  )
  update public.line_sticker_price_checks c set lease = gen_random_uuid(), next_at = now() + interval '2 minutes'
   from candidate where c.product_code = candidate.product_code returning c.*;
$$;
revoke all on function public.claim_line_sticker_price_check(text) from public, anon, authenticated;
grant execute on function public.claim_line_sticker_price_check(text) to service_role;
