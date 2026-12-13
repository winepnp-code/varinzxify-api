alter table public.line_sticker_catalog add column catalog_auto boolean not null default false;

create or replace function public.save_line_sticker_source(p_code text, p_name text, p_coins integer, p_image text, p_active boolean, p_linked boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.save_line_sticker(p_code, p_name, p_coins, p_image, p_active);
  update public.line_sticker_catalog set linked_catalog = p_linked, catalog_auto = false where product_code = p_code;
end;
$$;

create function public.buy_catalog_line_sticker(p_user uuid, p_email text, p_code text, p_recipient_enc text,
  p_price bigint, p_request text, p_verified_coins integer, p_name text, p_image text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_existing uuid; v_product public.line_sticker_catalog%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('line-sticker-order:' || p_user::text || ':' || p_request));
  select o.id into v_existing from public.orders o join public.line_sticker_deliveries d on d.order_id = o.id
    where o.user_id = p_user and o.idempotency_key = p_request;
  if found then return v_existing; end if;

  -- Serialize first-time purchases with staff edits of the same product.
  perform pg_advisory_xact_lock(hashtext('line-sticker:' || p_code));
  select * into v_product from public.line_sticker_catalog where product_code = p_code for update;
  if found and not v_product.active then raise exception 'line_sticker_unavailable'; end if;
  if found and not v_product.catalog_auto then
    return public.buy_verified_line_sticker(p_user, p_email, p_code, p_recipient_enc, p_price, p_request, p_verified_coins);
  end if;
  perform from public.line_sticker_rates where coins = p_verified_coins and cost_satang is not null
    and retail_markup_satang is not null and checked_at >= now() - interval '15 minutes' for share;
  if not found then raise exception 'line_sticker_unavailable'; end if;
  if v_product.product_code is null then
    perform public.save_line_sticker(p_code, p_name, p_verified_coins, p_image, true);
    update public.line_sticker_catalog set linked_catalog = true, catalog_auto = true where product_code = p_code;
  elsif v_product.coins is distinct from p_verified_coins then
    update public.line_sticker_catalog set coins = p_verified_coins where product_code = p_code;
  end if;
  return public.buy_verified_line_sticker(p_user, p_email, p_code, p_recipient_enc, p_price, p_request, p_verified_coins);
end;
$$;

revoke all on function public.buy_catalog_line_sticker(uuid,text,text,text,bigint,text,integer,text,text) from public, anon, authenticated;
grant execute on function public.buy_catalog_line_sticker(uuid,text,text,text,bigint,text,integer,text,text) to service_role;
