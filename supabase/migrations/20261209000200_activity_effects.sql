-- ไทม์ไลน์ร้าน (สินค้าใหม่ ปรับราคา เติมสต๊อก ลูกค้าซื้อ) + เอฟเฟคเทศกาล + Section ใหม่

-- ---------------------------------------------------------------------
-- ไทม์ไลน์
-- ---------------------------------------------------------------------
create table if not exists public.activity_feed (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('purchase', 'product_new', 'product_update', 'restock')),
  product_id uuid references public.products (id) on delete cascade,
  actor_masked text,
  title text not null,
  detail text,
  created_at timestamptz not null default now()
);
create index if not exists activity_feed_recent_idx on public.activity_feed (created_at desc);
alter table public.activity_feed enable row level security; -- อ่านผ่าน API เท่านั้น

/** ปิดชื่อบางส่วน: "wiiney" → "wi***y", "ab" → "a***" */
create or replace function public.mask_name(p text) returns text
language sql immutable set search_path = '' as $$
  select case
    when p is null or length(trim(p)) = 0 then 'ลูกค้า***'
    when length(trim(p)) <= 2 then left(trim(p), 1) || '***'
    else left(trim(p), 2) || '***' || right(trim(p), 1)
  end;
$$;

/** บันทึกเหตุการณ์ (กันซ้ำ: เหตุการณ์สินค้าเดียวกันชนิดเดียวกันไม่เกิน 1 ครั้งต่อชั่วโมง) */
create or replace function public.activity_add(p_kind text, p_product uuid, p_actor text, p_title text, p_detail text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_kind <> 'purchase' and exists (
    select 1 from public.activity_feed
     where kind = p_kind and product_id = p_product and created_at > now() - interval '1 hour'
  ) then return; end if;
  insert into public.activity_feed (kind, product_id, actor_masked, title, detail)
  values (p_kind, p_product, p_actor, p_title, p_detail);
  -- เก็บแค่ 60 วันล่าสุด (กินพื้นที่น้อย)
  if random() < 0.02 then
    delete from public.activity_feed where created_at < now() - interval '60 days';
  end if;
end;
$$;

create or replace function public.activity_on_order_paid() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_name text; v_first record; v_count integer;
begin
  if new.is_test or new.kind <> 'purchase' then return new; end if;
  select coalesce(p.display_name, split_part(new.email, '@', 1)) into v_name
    from (select 1) x left join public.profiles p on p.id = new.user_id;
  select pr.id as product_id, pr.name as product_name, v.name as variant_name into v_first
    from public.order_items i
    join public.product_variants v on v.id = i.variant_id
    join public.products pr on pr.id = v.product_id
   where i.order_id = new.id
   order by i.unit_price_satang desc limit 1;
  if v_first is null then return new; end if;
  select count(*) into v_count from public.order_items where order_id = new.id;
  perform public.activity_add('purchase', v_first.product_id, public.mask_name(v_name),
    v_first.product_name || case when v_count > 1 then ' และอีก ' || (v_count - 1) || ' รายการ' else '' end,
    v_first.variant_name);
  return new;
end;
$$;
drop trigger if exists activity_order_paid on public.orders;
create trigger activity_order_paid after update of status on public.orders
  for each row when (old.status = 'pending' and new.status = 'paid')
  execute function public.activity_on_order_paid();

create or replace function public.activity_on_product() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'active' and (tg_op = 'INSERT' or old.status is distinct from 'active') then
    perform public.activity_add('product_new', new.id, null, new.name, 'เปิดขายแล้ว');
  end if;
  return new;
end;
$$;
drop trigger if exists activity_product on public.products;
create trigger activity_product after insert or update of status on public.products
  for each row execute function public.activity_on_product();

create or replace function public.activity_on_variant() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_product public.products%rowtype;
begin
  select * into v_product from public.products where id = new.product_id;
  if v_product.status <> 'active' or not new.active then return new; end if;
  if tg_op = 'INSERT' then
    perform public.activity_add('product_update', new.product_id, null, v_product.name, 'เพิ่มแพ็กเกจ ' || new.name);
  elsif new.sale_price_satang < old.sale_price_satang then
    perform public.activity_add('product_update', new.product_id, null, v_product.name,
      new.name || ' ลดราคาเหลือ ฿' || to_char(new.sale_price_satang / 100.0, 'FM999,999,990.00'));
  elsif coalesce(new.stock_counter, 0) > coalesce(old.stock_counter, 0) then
    perform public.activity_add('restock', new.product_id, null, v_product.name, 'เติมสต๊อก ' || new.name);
  end if;
  return new;
end;
$$;
drop trigger if exists activity_variant on public.product_variants;
create trigger activity_variant after insert or update of sale_price_satang, stock_counter on public.product_variants
  for each row execute function public.activity_on_variant();

create or replace function public.activity_on_inventory() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v record;
begin
  select pr.id, pr.name, pr.status, va.name as variant_name into v
    from public.product_variants va join public.products pr on pr.id = va.product_id
   where va.id = new.variant_id;
  if v.status = 'active' then
    perform public.activity_add('restock', v.id, null, v.name, 'เติมสต๊อก ' || v.variant_name);
  end if;
  return new;
end;
$$;
drop trigger if exists activity_inventory on public.inventory;
create trigger activity_inventory after insert on public.inventory
  for each row when (new.status = 'available')
  execute function public.activity_on_inventory();

-- ---------------------------------------------------------------------
-- Section ใหม่ + การตั้งค่าเอฟเฟคเทศกาล
-- ---------------------------------------------------------------------
insert into public.site_sections (key, enabled, sort) values
  ('live_ticker', true, 2), ('shop_stats', true, 6), ('activity_timeline', true, 14)
on conflict (key) do nothing;

insert into public.store_settings (key, value, is_public) values
  ('effects', '{
    "enabled": true,
    "allow_customer": true,
    "schedule": [
      {"effect": "fireworks", "from": "12-28", "to": "01-03", "label": "ปีใหม่"},
      {"effect": "lanterns", "from": "02-15", "to": "02-19", "label": "ตรุษจีน"},
      {"effect": "hearts", "from": "02-10", "to": "02-15", "label": "วาเลนไทน์"},
      {"effect": "sakura", "from": "03-20", "to": "04-09", "label": "ฤดูใบไม้ผลิ"},
      {"effect": "water", "from": "04-10", "to": "04-16", "label": "สงกรานต์"},
      {"effect": "halloween", "from": "10-25", "to": "10-31", "label": "ฮาโลวีน"},
      {"effect": "krathong", "from": "11-20", "to": "11-26", "label": "ลอยกระทง"},
      {"effect": "snow", "from": "12-15", "to": "12-27", "label": "คริสต์มาส"}
    ]
  }', true)
on conflict (key) do nothing;
