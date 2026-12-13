update public.store_settings
   set value = '{"on_line_order_paid":true,"on_line_order_failed":true}'::jsonb || value
 where key = 'telegram';

-- แต่ละเหตุการณ์ของออเดอร์หรือความพยายามชำระเงินมี ref เดิมเมื่อทำซ้ำ
create function public.queue_line_order_telegram(p_event text, p_key text, p_text text) returns void
language sql security definer set search_path = '' as $$
  insert into public.outbox (kind, ref_id, payload)
  select 'telegram', md5(p_event || ':' || p_key)::uuid, jsonb_build_object('event', p_event, 'text', left(p_text, 3500))
    from public.store_settings
   where key = 'telegram' and p_event in ('line_order_paid', 'line_order_failed')
     and coalesce((value ->> 'enabled')::boolean, false)
     and coalesce((value ->> ('on_' || p_event))::boolean, false)
     and coalesce(value ->> 'chat_id', '') <> ''
  on conflict (kind, ref_id) do nothing;
$$;

create function public.notify_line_order() returns trigger
language plpgsql security definer set search_path = '' as $$
declare sale record; message text;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'queued' then return new; end if;
  elsif new.status not in ('refunded', 'review') or new.status = old.status then
    return new;
  end if;

  select order_no, amount_satang into sale from public.orders where id = new.order_id;
  if tg_op = 'INSERT' then
    perform public.queue_line_order_telegram('line_order_paid', new.order_id::text,
      'ออเดอร์ LINE ใหม่ ' || sale.order_no || ' · สินค้า ' || new.product_code || ' · ชำระแล้ว ' || public.baht(sale.amount_satang) || ' บาท');
  else
    message := case new.status when 'refunded' then 'ออเดอร์ LINE ส่งไม่สำเร็จ คืนเงินแล้ว ' else 'ออเดอร์ LINE ต้องตรวจสอบการส่ง ' end;
    perform public.queue_line_order_telegram('line_order_failed', new.order_id::text || ':' || new.status,
      message || sale.order_no || ' · สินค้า ' || new.product_code || coalesce(' · ' || left(nullif(new.note, ''), 160), ''));
  end if;
  return new;
end;
$$;

create trigger line_order_telegram after insert or update of status on public.line_sticker_deliveries
for each row execute function public.notify_line_order();

revoke all on function public.queue_line_order_telegram(text, text, text), public.notify_line_order() from public, anon, authenticated;
grant execute on function public.queue_line_order_telegram(text, text, text) to service_role;
