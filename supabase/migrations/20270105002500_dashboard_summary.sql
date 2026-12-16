-- สรุปทั้งร้านในคำสั่งเดียว ไม่ติดขีดจำกัดจำนวนแถวของ PostgREST
create index profiles_positive_balances_idx on public.profiles (balance_satang desc, id)
  where balance_satang > 0;

create function public.admin_dashboard_summary()
returns table (
  report_day date, members bigint, products bigint, in_stock bigint,
  holders bigint, balance_satang bigint, today_satang bigint, week_satang bigint, month_satang bigint, total_satang bigint
)
language sql stable security invoker set search_path = '' as $$
  with local_time as (
    select now() at time zone 'Asia/Bangkok' as local_now
  ), periods as (
    select local_now::date as report_day,
           date_trunc('day', local_now) at time zone 'Asia/Bangkok' as day_start,
           date_trunc('week', local_now) at time zone 'Asia/Bangkok' as week_start,
           date_trunc('month', local_now) at time zone 'Asia/Bangkok' as month_start
      from local_time
  ), accounts as (
    select count(*) as members, count(*) filter (where p.balance_satang > 0) as holders,
           coalesce(sum(p.balance_satang), 0)::bigint as balance_satang
      from public.profiles p
  ), topups as (
    -- นับเมื่อเครดิตเข้าจริงทุกช่องทาง หลังหักค่าธรรมเนียม ไม่รวมเงินคืนหรือปรับยอด
    select coalesce(sum(t.delta_satang) filter (where t.created_at >= d.day_start), 0)::bigint as today_satang,
           coalesce(sum(t.delta_satang) filter (where t.created_at >= d.week_start), 0)::bigint as week_satang,
           coalesce(sum(t.delta_satang) filter (where t.created_at >= d.month_start), 0)::bigint as month_satang,
           coalesce(sum(t.delta_satang), 0)::bigint as total_satang
      from public.wallet_transactions t cross join periods d
     where t.reason = 'topup' and t.delta_satang > 0 and t.created_at <= now()
  )
  select d.report_day, a.members,
         (select count(*) from public.products p where p.status <> 'archived'),
         -- ใช้จำนวนพร้อมขายจริง รวมแบบนับหน่วยและตัวนับ ไม่รวมสต็อกไม่จำกัด
         (select coalesce(sum(s.available), 0)::bigint
            from public.variant_stock s
            join public.product_variants v on v.id = s.variant_id
            join public.products p on p.id = s.product_id
           where v.active and p.status = 'active'),
         a.holders, a.balance_satang, t.today_satang, t.week_satang, t.month_satang, t.total_satang
    from periods d cross join accounts a cross join topups t;
$$;

revoke execute on function public.admin_dashboard_summary() from public, anon, authenticated;
grant execute on function public.admin_dashboard_summary() to service_role;
