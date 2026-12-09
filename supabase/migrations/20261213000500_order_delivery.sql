alter table public.product_variants
  add column delivery_template jsonb,
  add column provider_sku text,
  add column provider_requires_server boolean not null default false;
alter table public.inventory add column structured_delivery boolean not null default false;
alter table public.cart_items add column player_server text not null default '';
alter table public.cart_items drop constraint cart_items_cart_id_variant_id_player_uid_key;
alter table public.cart_items add unique (cart_id, variant_id, player_uid, player_server);
alter table public.order_items
  add column player_server text,
  add column delivery_mode_snapshot public.delivery_mode,
  add column provider_sku text,
  add column requires_delivery_login boolean not null default false;
create index order_items_waiting_variant_idx on public.order_items (variant_id)
  where delivered_at is null;

create or replace function public.place_order(
  p_user uuid, p_email text, p_items jsonb, p_payment_method public.payment_method,
  p_coupon_code text default null, p_idempotency_key text default null, p_hold_minutes integer default 15
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_game_test boolean := false; v_item jsonb; v_var record; v_qty integer; v_uid text;
  v_subtotal bigint := 0; v_cost bigint := 0; v_vip integer; v_discount bigint := 0;
  v_coupon uuid; v_coupon_discount bigint := 0;
begin
  if p_idempotency_key is not null and p_user is not null then
    select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
    if v_order is not null then return v_order; end if;
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 or jsonb_array_length(p_items) > 20 then
    raise exception 'cart_invalid';
  end if;

  -- รวมยอดก่อน (ตรวจสินค้า/ราคา)
  for v_item in select value from jsonb_array_elements(p_items) order by value ->> 'variant_id' loop
    select v.*, p.requires_uid, p.status as product_status into v_var
      from public.product_variants v join public.products p on p.id = v.product_id
     where v.id = (v_item ->> 'variant_id')::uuid and v.active for no key update of v;
    if not found or v_var.product_status <> 'active' then raise exception 'variant_unavailable:%', v_item ->> 'variant_id'; end if;
    v_qty := coalesce((v_item ->> 'quantity')::integer, 1);
    if v_qty < 1 or v_qty > 10 then raise exception 'quantity_invalid'; end if;
    v_uid := nullif(trim(v_item ->> 'player_uid'), '');
    if v_var.requires_uid and v_uid is null then raise exception 'player_uid_required:%', v_var.id; end if;
    if (v_var.delivery_template is not null or v_var.delivery_mode = 'provider') and p_user is null then
      raise exception 'delivery_login_required';
    end if;
    if v_var.delivery_mode = 'provider' then
      if coalesce(v_item ->> 'provider_test', '') <> 'true' or v_var.provider_sku is null or p_payment_method <> 'wallet' then
        raise exception 'provider_unavailable';
      end if;
      if v_qty <> 1 then raise exception 'provider_quantity'; end if;
      if v_uid is null then raise exception 'player_uid_required'; end if;
      if (v_var.provider_requires_server and nullif(trim(v_item ->> 'player_server'), '') is null)
          or length(v_item ->> 'player_server') > 60 then
        raise exception 'player_server_required';
      end if;
      v_game_test := true;
    end if;
    if v_item ? 'renewal_of' and (v_item ->> 'renewal_of') is not null then
      if not v_var.renewable or p_user is null or not exists (
        select 1 from public.subscriptions s where s.order_item_id = (v_item ->> 'renewal_of')::uuid and s.user_id = p_user and s.variant_id = v_var.id
      ) then raise exception 'renewal_invalid'; end if;
    end if;
    v_subtotal := v_subtotal + public.clearance_price(v_var.id) * v_qty;
    v_cost := v_cost + coalesce(v_var.cost_price_satang, 0) * v_qty;
  end loop;

  if p_user is not null then
    v_vip := public.current_vip_discount(p_user);
    v_discount := floor(v_subtotal * v_vip / 100.0)::bigint;
  end if;
  if p_coupon_code is not null and length(trim(p_coupon_code)) > 0 then
    select e.coupon_id, e.discount_satang into v_coupon, v_coupon_discount
      from public.evaluate_coupon(p_coupon_code, p_user, v_subtotal - v_discount) e;
    v_discount := v_discount + v_coupon_discount;
  end if;
  if v_subtotal - v_discount < 2000 and p_payment_method <> 'merchant_credit' then
    raise exception 'amount_too_low'; -- ช่องทางชำระเงินออนไลน์กำหนดขั้นต่ำ 20 บาท
  end if;

  insert into public.orders (user_id, email, subtotal_satang, discount_satang, amount_satang, cost_satang, coupon_id,
                             payment_method, idempotency_key, is_test)
  values (p_user, lower(trim(p_email)), v_subtotal, v_discount, v_subtotal - v_discount, v_cost, v_coupon,
          p_payment_method, p_idempotency_key, v_game_test)
  returning id into v_order;

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang, player_uid, renewal_of, player_server, delivery_mode_snapshot, provider_sku, requires_delivery_login)
  select v_order, v.id, coalesce((it ->> 'quantity')::integer, 1), public.clearance_price(v.id), coalesce(v.cost_price_satang, 0),
         nullif(trim(it ->> 'player_uid'), ''), (it ->> 'renewal_of')::uuid, nullif(trim(it ->> 'player_server'), ''), v.delivery_mode, v.provider_sku,
         v.delivery_template is not null or v.delivery_mode = 'provider'
    from jsonb_array_elements(p_items) it
    join public.product_variants v on v.id = (it ->> 'variant_id')::uuid;

  perform public.reserve_order_stock(v_order, p_hold_minutes);
  return v_order;
end;
$$;

create function public.keep_pending_delivery_mode() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.delivery_mode is distinct from new.delivery_mode and exists (
    select from public.order_items i join public.orders o on o.id = i.order_id
    where i.variant_id = old.id and i.delivered_at is null
      and o.status in ('pending', 'paid', 'processing')
  ) then raise exception 'delivery_mode_in_use'; end if;
  return new;
end;
$$;
create trigger keep_pending_delivery_mode before update of delivery_mode on public.product_variants
for each row execute function public.keep_pending_delivery_mode();

create table public.game_delivery_jobs (
  order_item_id uuid primary key references public.order_items(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued', 'processing', 'succeeded', 'review')),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  claim_token uuid,
  provider_reference text,
  review_reason text,
  updated_at timestamptz not null default now()
);
create index game_delivery_jobs_ready on public.game_delivery_jobs(available_at) where status in ('queued', 'processing');
alter table public.game_delivery_jobs enable row level security;
grant select, insert, update on public.game_delivery_jobs to service_role;

-- เข้าคิวในธุรกรรมเดียวกับการจ่ายเงิน ใช้ได้กับทุกช่องทางชำระเงิน
create function public.queue_game_delivery() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.paid_at is null and new.paid_at is not null then
    insert into public.game_delivery_jobs (order_item_id)
      select id from public.order_items where order_id = new.id and delivery_mode_snapshot = 'provider'
      on conflict do nothing;
  end if;
  return new;
end;
$$;
create trigger queue_game_delivery after update of paid_at on public.orders
for each row execute function public.queue_game_delivery();

create function public.claim_game_delivery()
returns table(item_id uuid, token uuid, attempt integer, reference text, sku text, uid text, server text)
language sql security definer set search_path = '' as $$
  with next_job as (
    select j.order_item_id from public.game_delivery_jobs j
    join public.order_items i on i.id = j.order_item_id
    join public.orders o on o.id = i.order_id
    where j.status in ('queued', 'processing') and j.available_at <= now()
      and o.is_test and o.status in ('paid', 'processing')
      and i.delivered_at is null
    order by j.available_at limit 1 for update of j skip locked
  ), claimed as (
    update public.game_delivery_jobs j
       set status = 'processing', attempts = j.attempts + 1, claim_token = gen_random_uuid(),
           available_at = now() + interval '60 seconds', updated_at = now()
      from next_job n where j.order_item_id = n.order_item_id
    returning j.*
  )
  select c.order_item_id, c.claim_token, c.attempts, c.provider_reference, i.provider_sku, i.player_uid, i.player_server
  from claimed c join public.order_items i on i.id = c.order_item_id;
$$;

create function public.finish_game_delivery(
  p_item uuid, p_token uuid, p_status text, p_reference text, p_reason text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype;
begin
  if p_status is null or p_status not in ('processing', 'succeeded', 'review') then raise exception 'invalid_game_delivery_status'; end if;
  select o.* into v_order from public.orders o join public.order_items i on i.order_id = o.id where i.id = p_item for update of o;
  if not found or v_order.status not in ('paid', 'processing') then return false; end if;
  update public.game_delivery_jobs
    set status = p_status, provider_reference = coalesce(p_reference, provider_reference),
        review_reason = p_reason, claim_token = null, available_at = now() + interval '10 seconds', updated_at = now()
    where order_item_id = p_item and claim_token = p_token and status = 'processing';
  if not found then return false; end if;
  if p_status = 'succeeded' then
    update public.order_items set delivered_at = now(), delivery_note = null where id = p_item and delivered_at is null;
    if not exists (select from public.order_items where order_id = v_order.id and delivered_at is null) then
      update public.orders set status = 'delivered', delivered_at = now() where id = v_order.id;
    end if;
    if v_order.user_id is not null then
      insert into public.notifications(user_id, type, title, body, link)
        values(v_order.user_id, 'order', 'เติมเกมสำเร็จ', 'ดูสถานะได้ที่ประวัติคำสั่งซื้อ', '/account/orders/' || v_order.id);
    end if;
  end if;
  return true;
end;
$$;
revoke execute on function public.claim_game_delivery(), public.finish_game_delivery(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.claim_game_delivery(), public.finish_game_delivery(uuid, uuid, text, text, text) to service_role;
