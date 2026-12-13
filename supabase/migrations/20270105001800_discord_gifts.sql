create table public.discord_gift_catalog (
  sku text primary key check (sku ~ '^[0-9]{1,24}$'),
  name text not null,
  image_url text,
  reference_satang integer check (reference_satang > 0),
  cost_satang integer not null check (cost_satang > 0),
  sale_satang integer check (sale_satang > 0),
  active boolean not null default false,
  checked_at timestamptz not null,
  variant_id uuid unique references public.product_variants(id)
);

create table public.discord_gift_jobs (
  order_id uuid primary key references public.orders(id),
  item_id uuid not null unique references public.order_items(id),
  sku text not null references public.discord_gift_catalog(sku),
  partner_ref text not null unique,
  provider_order text,
  status text not null default 'queued' check (status in ('queued','processing','review','succeeded','refunded')),
  gift_enc text,
  reason text,
  attempts int not null default 0,
  available_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  lease uuid
);
create index discord_gift_jobs_due on public.discord_gift_jobs(available_at) where status in ('queued','processing');

alter table public.discord_gift_catalog enable row level security;
alter table public.discord_gift_jobs enable row level security;
revoke all on public.discord_gift_catalog, public.discord_gift_jobs from public, anon, authenticated;
grant select, insert, update on public.discord_gift_catalog, public.discord_gift_jobs to service_role;

create function public.buy_discord_gift(p_user uuid, p_email text, p_sku text, p_price integer, p_request text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_order uuid; v_item uuid; v_payment uuid; v_category uuid; v_product uuid; v_variant uuid;
  v_sku public.discord_gift_catalog%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('discord-order:' || p_user::text || ':' || p_request));
  select o.id into v_order from public.orders o join public.discord_gift_jobs j on j.order_id = o.id
    where o.user_id = p_user and o.idempotency_key = p_request;
  if found then return v_order; end if;
  select * into v_sku from public.discord_gift_catalog where sku = p_sku for update;
  if not found or not v_sku.active or v_sku.checked_at < now() - interval '15 minutes'
    or v_sku.sale_satang is null or v_sku.sale_satang < v_sku.cost_satang then return null; end if;
  if v_sku.sale_satang <> p_price then return null; end if;
  v_variant := v_sku.variant_id;
  if v_variant is null then
    insert into public.categories (slug, name, active) values ('discord-gifts-internal', 'ของตกแต่ง Discord', false)
      on conflict (slug) do update set active = false returning id into v_category;
    insert into public.products (category_id, slug, name, status)
      values (v_category, 'discord-gift-' || p_sku, v_sku.name, 'draft') returning id into v_product;
    insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode, active, renewable)
      values (v_product, 'discord-gift', 'Discord Gift', p_price, 'manual', false, false) returning id into v_variant;
    update public.discord_gift_catalog set variant_id = v_variant where sku = p_sku;
  end if;
  insert into public.orders (user_id, email, subtotal_satang, amount_satang, cost_satang, payment_method, idempotency_key)
    values (p_user, lower(p_email), p_price, p_price, v_sku.cost_satang, 'wallet', p_request) returning id into v_order;
  insert into public.order_items (order_id, variant_id, unit_price_satang, unit_cost_satang, delivery_mode_snapshot, requires_delivery_login)
    values (v_order, v_variant, p_price, v_sku.cost_satang, 'manual', true) returning id into v_item;
  insert into public.payments (order_id, method, provider, amount_satang)
    values (v_order, 'wallet', 'wallet', p_price) returning id into v_payment;
  if not public.pay_order_with_wallet(v_order, p_user, v_payment) then raise exception 'payment_failed'; end if;
  update public.order_items set delivery_mode_snapshot = 'provider', delivery_note = 'discord_gift_pending' where id = v_item;
  insert into public.discord_gift_jobs(order_id, item_id, sku, partner_ref)
    values (v_order, v_item, p_sku, 'VZX-DG-' || v_order::text);
  return v_order;
end;
$$;

create function public.claim_discord_gifts() returns setof public.discord_gift_jobs
language sql security definer set search_path = '' as $$
  with due as (
    select order_id from public.discord_gift_jobs where status in ('queued','processing') and available_at <= now()
    order by available_at limit 8 for update skip locked
  )
  update public.discord_gift_jobs j set status = 'processing', lease = gen_random_uuid(),
    attempts = attempts + 1, available_at = now() + interval '2 minutes'
    from due where j.order_id = due.order_id returning j.*;
$$;

create function public.settle_discord_gift(p_ref text, p_status text, p_provider text, p_gift text, p_reason text, p_lease uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_job public.discord_gift_jobs%rowtype; v_order public.orders%rowtype;
begin
  if p_status not in ('processing','review','succeeded','refunded') or (p_status = 'succeeded' and p_gift is null) then return false; end if;
  select * into v_job from public.discord_gift_jobs where partner_ref = p_ref for update;
  if not found or v_job.status in ('succeeded','refunded') or (p_lease is not null and v_job.lease is distinct from p_lease)
    or (p_status = 'processing' and v_job.status = 'review') then return false; end if;
  select * into v_order from public.orders where id = v_job.order_id for update;
  if v_order.status not in ('paid','processing') then return false; end if;
  update public.discord_gift_jobs set status = p_status, provider_order = coalesce(p_provider, provider_order),
    gift_enc = p_gift, reason = p_reason, lease = null, available_at = now() + interval '1 minute'
    where order_id = v_order.id;
  if p_status = 'succeeded' then
    insert into public.inventory (variant_id, secret_ciphertext, status, reserved_order_id, delivered_order_item_id, delivered_at)
      select variant_id, p_gift, 'delivered', v_order.id, id, now() from public.order_items where id = v_job.item_id;
    update public.order_items set delivered_at = now(), delivery_note = 'discord_gift_sent' where id = v_job.item_id;
    update public.orders set status = 'delivered', delivered_at = now() where id = v_order.id;
  elsif p_status = 'refunded' then
    perform public.wallet_apply(v_order.user_id, v_order.amount_satang, 'refund', v_order.id, 'คืนเงิน Discord Gift');
    update public.order_items set delivery_note = 'discord_gift_refunded' where id = v_job.item_id;
    update public.payments set status = 'refunded' where order_id = v_order.id and status = 'successful';
    update public.orders set status = 'refunded' where id = v_order.id;
  end if;
  if p_status in ('succeeded','refunded') then
    insert into public.notifications(user_id, type, title, link) values (v_order.user_id, 'order',
      case when p_status = 'succeeded' then 'ได้รับ Discord Gift แล้ว' else 'คืนเงิน Discord Gift เข้ากระเป๋าแล้ว' end,
      '/account/orders/' || v_order.id);
  end if;
  return true;
end;
$$;

revoke all on function public.buy_discord_gift(uuid,text,text,integer,text), public.claim_discord_gifts(),
  public.settle_discord_gift(text,text,text,text,text,uuid) from public, anon, authenticated;
grant execute on function public.buy_discord_gift(uuid,text,text,integer,text), public.claim_discord_gifts(),
  public.settle_discord_gift(text,text,text,text,text,uuid) to service_role;
