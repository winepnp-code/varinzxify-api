-- ตรวจว่าข้อมูลแคตตาล็อกที่เพิ่งตรวจตรงกับสินค้า ณ เวลาที่หักเงินจริง
create function public.buy_verified_line_sticker(p_user uuid, p_email text, p_code text, p_recipient_enc text,
  p_price bigint, p_request text, p_verified_coins integer)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_existing uuid; v_product public.line_sticker_catalog%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('line-sticker-order:' || p_user::text || ':' || p_request));
  select o.id into v_existing from public.orders o join public.line_sticker_deliveries d on d.order_id = o.id
    where o.user_id = p_user and o.idempotency_key = p_request;
  if found then return v_existing; end if;
  select * into v_product from public.line_sticker_catalog where product_code = p_code for share;
  if found and v_product.linked_catalog and v_product.coins is distinct from p_verified_coins then
    raise exception 'line_sticker_price_changed';
  end if;
  return public.buy_line_sticker(p_user, p_email, p_code, p_recipient_enc, p_price, p_request);
end;
$$;

revoke all on function public.buy_verified_line_sticker(uuid,text,text,text,bigint,text,integer) from public, anon, authenticated;
grant execute on function public.buy_verified_line_sticker(uuid,text,text,text,bigint,text,integer) to service_role;
