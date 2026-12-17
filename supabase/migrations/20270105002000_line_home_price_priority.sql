-- จองได้สูงสุด 18 จาก 24 งานให้หน้าแรก เริ่มทยอยต่ออายุก่อนครบหนึ่งชั่วโมง
create function public.claim_line_home_price_checks(p_home text[])
returns setof public.line_sticker_price_checks
language sql security definer set search_path = '' as $$
  with featured as (
    select product_code from public.line_sticker_price_checks
    where product_code = any(p_home) and (
      next_at <= now() or
      (status = 'confirmed' and lease is null and checked_at <= now() - interval '20 minutes')
    )
    order by next_at, product_code limit 18 for update skip locked
  ), regular as (
    select product_code from public.line_sticker_price_checks
    where next_at <= now() and product_code not in (select product_code from featured)
    order by next_at, product_code limit (24 - (select count(*) from featured)) for update skip locked
  )
  update public.line_sticker_price_checks c
    set next_at = now() + interval '2 minutes', lease = gen_random_uuid()
    where c.product_code in (select product_code from featured union all select product_code from regular)
    returning c.*;
$$;
revoke all on function public.claim_line_home_price_checks(text[]) from public, anon, authenticated;
grant execute on function public.claim_line_home_price_checks(text[]) to service_role;
