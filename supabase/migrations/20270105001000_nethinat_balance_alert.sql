update public.store_settings
   set value = '{"on_nethinat_balance":true,"nethinat_low_balance_baht":100}'::jsonb || value
 where key = 'telegram';

-- ใช้คิว Telegram เดิมและกันแจ้งซ้ำเมื่อ cron ทำงานพร้อมกัน
create function public.queue_nethinat_balance_alert(p_balance_satang bigint) returns uuid
language plpgsql security definer set search_path = '' as $$
declare settings jsonb; limit_satang bigint; alert_ref uuid;
begin
  perform pg_advisory_xact_lock(hashtext('nethinat-balance-alert'));
  select value into settings from public.store_settings where key = 'telegram';
  limit_satang := coalesce((settings ->> 'nethinat_low_balance_baht')::bigint, 100) * 100;
  if not coalesce((settings ->> 'enabled')::boolean, false)
     or not coalesce((settings ->> 'on_nethinat_balance')::boolean, false)
     or coalesce(settings ->> 'chat_id', '') = ''
     or limit_satang <= 0 or p_balance_satang is null or p_balance_satang < 0 or p_balance_satang > limit_satang then
    return null;
  end if;

  select ref_id into alert_ref from public.outbox
   where kind = 'telegram' and payload ->> 'event' = 'nethinat_balance'
     and created_at >= now() - interval '24 hours'
   order by id desc limit 1;
  if found then return alert_ref; end if;

  perform public.queue_telegram('nethinat_balance',
    'เครดิต Nethinat ใกล้หมด เหลือ ' || public.baht(p_balance_satang) || ' บาท (เกณฑ์แจ้งเตือน ' || public.baht(limit_satang) || ' บาท)');
  select ref_id into alert_ref from public.outbox
   where kind = 'telegram' and payload ->> 'event' = 'nethinat_balance' and created_at >= now()
   order by id desc limit 1;
  return alert_ref;
end;
$$;

revoke all on function public.queue_nethinat_balance_alert(bigint) from public, anon, authenticated;
grant execute on function public.queue_nethinat_balance_alert(bigint) to service_role;
