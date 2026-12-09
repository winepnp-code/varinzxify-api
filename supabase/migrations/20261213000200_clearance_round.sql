-- ราคาลดของค้างสต๊อก: ปัดลงเป็นบาทเต็ม (เดิม ฿49 ลด 10% = ฿44.10 → ตอนนี้ ฿44)
-- ปัดลง = ลูกค้าจ่ายน้อยลงเสมอ · ยังไม่ต่ำกว่าต้นทุน · ลด 0% = ราคาเดิมทุกสตางค์
-- (ทับฟังก์ชันใน 20261213000100_clearance.sql ส่วนอื่นเหมือนเดิม)
create or replace function public.clearance_list(p_variant uuid default null)
returns table (variant_id uuid, product_id uuid, stuck_units integer, available integer,
               percent integer, price_satang bigint, live boolean)
language sql stable security definer set search_path = '' as $$
  with cfg as (
    select coalesce((s.value ->> 'enabled')::boolean, true) as enabled,
           greatest(coalesce((s.value ->> 'min_units')::integer, 5), 1) as min_units,
           least(greatest(coalesce((s.value ->> 'discount_percent')::integer, 0), 0), 90) as pct,
           -- เที่ยงคืนวันนี้ตามเวลาไทย (UTC+7 ไม่มีเวลาออมแสง)
           ((date_trunc('day', (now() at time zone 'UTC') + interval '7 hours') - interval '7 hours') at time zone 'UTC') as midnight
      from (select coalesce((select value from public.store_settings where key = 'stock_push'), '{}'::jsonb) as value) s
  ),
  stock as (
    select v.id, v.product_id, v.sale_price_satang, v.cost_price_satang,
           case when v.delivery_mode = 'inventory' then
                  (select count(*) from public.inventory i
                    where i.variant_id = v.id and i.status = 'available' and i.created_at < cfg.midnight)::integer
                when v.stock_counter is not null and coalesce(v.restocked_at, '-infinity'::timestamptz) < cfg.midnight then
                  v.stock_counter
                else 0 end as stuck,
           case when v.delivery_mode = 'inventory' then
                  (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'available')::integer
                else coalesce(v.stock_counter, 0) end as avail
      from public.product_variants v
      join public.products p on p.id = v.product_id
      cross join cfg
     where v.active and p.status = 'active' and v.sale_type = 'instant'
       and (p_variant is null or v.id = p_variant)
  )
  select s.id, s.product_id, s.stuck, s.avail, cfg.pct,
         case when cfg.pct = 0 then s.sale_price_satang
         else least(s.sale_price_satang,
                    greatest((floor(s.sale_price_satang * (100 - cfg.pct) / 10000.0) * 100)::bigint,
                             coalesce(s.cost_price_satang, 1), 1))
         end,
         cfg.enabled
    from stock s cross join cfg
   where s.stuck >= cfg.min_units;
$$;

revoke execute on function public.clearance_list from public, anon, authenticated;
