-- แคตตาล็อก LINE เก็บแยกจากสินค้าหน้าร้านทั่วไป แต่ใช้คำสั่งซื้อและกระเป๋าเงินชุดเดิม
create table public.line_sticker_rates (
  coins integer primary key check (coins between 1 and 999999),
  cost_satang bigint check (cost_satang > 0),
  retail_markup_satang integer check (retail_markup_satang >= 0),
  reseller_markup_satang integer check (reseller_markup_satang >= 0),
  checked_at timestamptz,
  check (reseller_markup_satang is null or (retail_markup_satang is not null and reseller_markup_satang <= retail_markup_satang))
);

create table public.line_sticker_catalog (
  product_code text primary key check (product_code ~ '^[1-9][0-9]{0,11}$'),
  name text not null check (char_length(name) between 1 and 120),
  coins integer not null references public.line_sticker_rates (coins),
  image_url text,
  active boolean not null default false,
  variant_id uuid not null unique references public.product_variants (id)
);

create table public.line_sticker_deliveries (
  order_id uuid primary key references public.orders (id),
  item_id uuid not null unique references public.order_items (id),
  product_code text not null,
  recipient_enc text not null,
  status text not null default 'queued' check (status in ('queued', 'processing', 'review', 'succeeded', 'refunded')),
  partner_order_no text,
  submitted_at timestamptz,
  available_at timestamptz not null default now(),
  claim_token uuid,
  note text,
  created_at timestamptz not null default now()
);
create index line_sticker_delivery_queue on public.line_sticker_deliveries (available_at)
  where status in ('queued', 'processing');

alter table public.line_sticker_rates enable row level security;
alter table public.line_sticker_catalog enable row level security;
alter table public.line_sticker_deliveries enable row level security;
revoke all on public.line_sticker_rates, public.line_sticker_catalog, public.line_sticker_deliveries from public, anon, authenticated;
grant select, insert, update on public.line_sticker_rates, public.line_sticker_catalog, public.line_sticker_deliveries to service_role;

create function public.invalidate_line_sticker_costs() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.line_sticker_rates set cost_satang = null, checked_at = null where cost_satang is not null;
  return new;
end;
$$;
create trigger invalidate_line_sticker_costs after insert or update of api_key_enc on public.nethinat_credentials
for each row execute function public.invalidate_line_sticker_costs();

create function public.sync_line_sticker_costs(p_rates jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('line-sticker-costs'));
  update public.line_sticker_rates set cost_satang = null where not exists (
    select from jsonb_to_recordset(p_rates) as src(coins integer, cost_satang bigint)
    where src.coins = line_sticker_rates.coins
  ) and cost_satang is not null;
  insert into public.line_sticker_rates (coins, cost_satang, checked_at)
  select src.coins, src.cost_satang, now()
    from jsonb_to_recordset(p_rates) as src(coins integer, cost_satang bigint)
  on conflict (coins) do update set cost_satang = excluded.cost_satang, checked_at = excluded.checked_at;
end;
$$;

create function public.save_line_sticker(p_code text, p_name text, p_coins integer, p_image text, p_active boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare v_category uuid; v_product uuid; v_variant uuid;
begin
  perform pg_advisory_xact_lock(hashtext('line-sticker:' || p_code));
  insert into public.line_sticker_rates (coins) values (p_coins) on conflict do nothing;
  insert into public.categories (slug, name, active) values ('line-sticker-fulfilment', 'สติกเกอร์ LINE', false) on conflict do nothing;
  select id into v_category from public.categories where slug = 'line-sticker-fulfilment';
  insert into public.products (category_id, slug, name, status)
  values (v_category, 'line-sticker-' || p_code, p_name, 'draft')
  on conflict (slug) do update set name = excluded.name, status = 'draft' returning id into v_product;
  insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode, active, renewable)
  values (v_product, 'line-gift', 'ส่งของขวัญ LINE', 1, 'manual', false, false)
  on conflict (product_id, code) do update set active = false returning id into v_variant;
  insert into public.line_sticker_catalog (product_code, name, coins, image_url, active, variant_id)
  values (p_code, p_name, p_coins, p_image, p_active, v_variant)
  on conflict (product_code) do update set name = excluded.name, coins = excluded.coins,
    image_url = excluded.image_url, active = excluded.active;
end;
$$;

-- จ่ายและเข้าคิวในธุรกรรมเดียว ยืนยันราคาที่ลูกค้าเห็นหลังล็อกสินค้าและเรทแล้ว
create function public.buy_line_sticker(p_user uuid, p_email text, p_code text, p_recipient_enc text, p_price bigint, p_request text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_order uuid; v_item uuid; v_payment uuid; v_product public.line_sticker_catalog%rowtype;
  v_rate public.line_sticker_rates%rowtype; v_price bigint;
begin
  perform pg_advisory_xact_lock(hashtext('line-sticker-order:' || p_user::text || ':' || p_request));
  select o.id into v_order from public.orders o join public.line_sticker_deliveries d on d.order_id = o.id
    where o.user_id = p_user and o.idempotency_key = p_request;
  if found then return v_order; end if;
  if not exists (select from public.nethinat_credentials) then raise exception 'line_sticker_unavailable'; end if;
  select * into v_product from public.line_sticker_catalog where product_code = p_code and active for share;
  if not found then raise exception 'line_sticker_unavailable'; end if;
  select * into v_rate from public.line_sticker_rates where coins = v_product.coins for share;
  if v_rate.cost_satang is null or v_rate.retail_markup_satang is null or v_rate.checked_at < now() - interval '15 minutes'
    then raise exception 'line_sticker_unavailable'; end if;
  v_price := v_rate.cost_satang + case when public.is_reseller(p_user)
    then coalesce(v_rate.reseller_markup_satang, v_rate.retail_markup_satang) else v_rate.retail_markup_satang end;
  if v_price is distinct from p_price then raise exception 'line_sticker_price_changed'; end if;
  insert into public.orders (user_id, email, subtotal_satang, amount_satang, cost_satang, payment_method, idempotency_key)
    values (p_user, lower(p_email), v_price, v_price, v_rate.cost_satang, 'wallet', p_request) returning id into v_order;
  insert into public.order_items (order_id, variant_id, unit_price_satang, unit_cost_satang, delivery_mode_snapshot, requires_delivery_login)
    values (v_order, v_product.variant_id, v_price, v_rate.cost_satang, 'manual', true) returning id into v_item;
  insert into public.payments (order_id, method, provider, amount_satang)
    values (v_order, 'wallet', 'wallet', v_price) returning id into v_payment;
  if not public.pay_order_with_wallet(v_order, p_user, v_payment) then raise exception 'payment_failed'; end if;
  -- หลังจ่ายแล้วระบุเป็น provider เพื่อให้เส้นทางส่งของด้วยมือและคืนเงินทั่วไปไม่รับรายการที่ยังค้าง
  update public.order_items set delivery_mode_snapshot = 'provider', delivery_note = 'line_sticker_pending' where id = v_item;
  insert into public.line_sticker_deliveries (order_id, item_id, product_code, recipient_enc)
    values (v_order, v_item, p_code, p_recipient_enc);
  return v_order;
end;
$$;

create function public.claim_line_sticker(p_order uuid default null) returns setof public.line_sticker_deliveries
language sql security definer set search_path = '' as $$
  with entry as (
    select order_id from public.line_sticker_deliveries
    where status in ('queued', 'processing') and available_at <= now()
      and (p_order is null or order_id = p_order)
    order by available_at limit 1 for update skip locked
  ), job as (
    update public.line_sticker_deliveries d set claim_token = gen_random_uuid(),
      available_at = now() + interval '180 seconds', status = 'processing'
    from entry where d.order_id = entry.order_id returning d.*
  ) select * from job;
$$;

-- จองสิทธิ์ส่งครั้งแรกก่อนเรียก API เพื่อให้คิวที่ฟื้นจาก timeout ไปถามสถานะเท่านั้น
create function public.start_line_sticker_submission(p_order uuid, p_token uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('line-sticker-submit-limit'));
  if (select count(*) from public.line_sticker_deliveries where submitted_at > now() - interval '1 minute') >= 25 then
    return false;
  end if;
  update public.line_sticker_deliveries set submitted_at = now()
    where order_id = p_order and claim_token = p_token and submitted_at is null;
  return found;
end;
$$;

create function public.settle_line_sticker(p_order uuid, p_token uuid, p_status text, p_partner_no text, p_note text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype; v_job public.line_sticker_deliveries%rowtype;
begin
  if p_status not in ('processing','review','succeeded','refunded') then raise exception 'invalid_line_sticker_status'; end if;
  select * into v_job from public.line_sticker_deliveries where order_id = p_order for update;
  if not found or v_job.claim_token is distinct from p_token or p_token is null or v_job.status <> 'processing' then return false; end if;
  select * into v_order from public.orders where id = p_order for update;
  if v_order.status not in ('paid', 'processing') then return false; end if;
  update public.line_sticker_deliveries set status = p_status, claim_token = null,
    partner_order_no = coalesce(p_partner_no, partner_order_no), note = p_note,
    available_at = now() + interval '30 seconds' where order_id = p_order;
  if p_status = 'succeeded' then
    update public.order_items set delivered_at = now(), delivery_note = 'ส่งของขวัญเข้า LINE แล้ว' where id = v_job.item_id;
    update public.orders set status = 'delivered', delivered_at = now() where id = p_order;
  elsif p_status = 'refunded' then
    perform public.wallet_apply(v_order.user_id, v_order.amount_satang, 'refund', p_order, 'คืนเงินสติกเกอร์ LINE ' || v_order.order_no);
    update public.order_items set delivery_note = 'ส่งไม่สำเร็จ คืนเงินเข้ากระเป๋าแล้ว' where id = v_job.item_id;
    update public.payments set status = 'refunded' where order_id = p_order and status = 'successful';
    update public.orders set status = 'refunded' where id = p_order;
  end if;
  if p_status in ('succeeded', 'refunded') then
    insert into public.notifications(user_id, type, title, link) values (v_order.user_id, 'order',
      case when p_status = 'succeeded' then 'ส่งสติกเกอร์ LINE แล้ว' else 'คืนเงินสติกเกอร์ LINE เข้ากระเป๋าแล้ว' end,
      '/account/orders/' || p_order);
  end if;
  return true;
end;
$$;

revoke all on function public.sync_line_sticker_costs(jsonb), public.save_line_sticker(text,text,integer,text,boolean),
  public.buy_line_sticker(uuid,text,text,text,bigint,text), public.claim_line_sticker(uuid),
  public.start_line_sticker_submission(uuid,uuid), public.settle_line_sticker(uuid,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.sync_line_sticker_costs(jsonb), public.save_line_sticker(text,text,integer,text,boolean),
  public.buy_line_sticker(uuid,text,text,text,bigint,text), public.claim_line_sticker(uuid),
  public.start_line_sticker_submission(uuid,uuid), public.settle_line_sticker(uuid,uuid,text,text,text) to service_role;
