-- =====================================================================
-- หมวดหมู่แบบต้นไม้ + หมวดแนะนำ + ส่วนลดหมวด
--   หลังบ้าน /admin/categories (varinzxify-client/src/app/admin/categories)
--   API modules/categories (move/reorder) · ราคาหน้าร้าน products/clearance.ts
-- กติกา:
--   - ลึกไม่เกิน 3 ชั้น · ย้ายวนเข้าใต้ตัวเองไม่ได้
--   - หมวดที่มีหมวดย่อย = "หมวดรวม" ใส่สินค้าตรงไม่ได้ (สินค้าอยู่ที่หมวดปลายทางเท่านั้น)
--   - ซ่อนหมวดแม่ = ซ่อนหมวดย่อยทั้งหมดด้วย
--   - ส่วนลดหมวด (%) ใช้กับร้านค้าปกติเท่านั้น: ไม่ใช้กับเติมเกม wePAY (provider) และแอปพรีเมียม (form_template_id)
--     ราคาต่อชิ้น = ราคาที่ถูกกว่าระหว่าง "ล้างสต๊อก" กับ "ส่วนลดหมวด" (ไม่ลดซ้อน) แล้วค่อยคิด VIP/คูปองเหมือนเดิม
-- =====================================================================

alter table public.categories
  add column parent_id uuid references public.categories (id) on delete restrict,
  add column featured boolean not null default false,
  add column featured_sort integer not null default 0,
  add column discount_percent integer not null default 0 check (discount_percent between 0 and 90),
  add constraint categories_not_self_parent check (parent_id is null or parent_id <> id);

create index categories_parent_idx on public.categories (parent_id, sort);

-- ระดับชั้นของหมวด (หมวดหลัก = 1)
create function public.category_depth(p_id uuid) returns integer
language sql stable security definer set search_path = '' as $$
  with recursive up as (
    select c.id, c.parent_id, 1 as depth from public.categories c where c.id = p_id
    union all
    select c.id, c.parent_id, up.depth + 1 from public.categories c join up on c.id = up.parent_id
     where up.depth < 10
  )
  select coalesce(max(depth), 0) from up;
$$;

-- ความสูงของกิ่ง (หมวดที่ไม่มีลูก = 1)
create function public.category_height(p_id uuid) returns integer
language sql stable security definer set search_path = '' as $$
  with recursive down as (
    select c.id, 1 as h from public.categories c where c.id = p_id
    union all
    select c.id, down.h + 1 from public.categories c join down on c.parent_id = down.id
     where down.h < 10
  )
  select coalesce(max(h), 0) from down;
$$;

-- ตรวจทุกครั้งที่ตั้ง/เปลี่ยนหมวดแม่ (ทั้งจาก move_category และจากฟอร์มหลังบ้าน)
create function public.category_tree_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.parent_id is not null and (tg_op = 'INSERT' or new.parent_id is distinct from old.parent_id) then
    -- วน: หมวดแม่ใหม่อยู่ใต้ตัวเอง
    if tg_op = 'UPDATE' and exists (
      with recursive up as (
        select c.id, c.parent_id from public.categories c where c.id = new.parent_id
        union all
        select c.id, c.parent_id from public.categories c join up on c.id = up.parent_id
      ) select 1 from up where up.id = new.id
    ) then raise exception 'category_cycle'; end if;
    if exists (select 1 from public.products p where p.category_id = new.parent_id) then
      raise exception 'category_parent_has_products';
    end if;
    if public.category_depth(new.parent_id)
       + (case when tg_op = 'UPDATE' then public.category_height(new.id) else 1 end) > 3 then
      raise exception 'category_too_deep';
    end if;
  end if;
  return new;
end;
$$;

create trigger categories_tree_guard before insert or update of parent_id on public.categories
  for each row execute function public.category_tree_guard();

-- ซ่อนหมวดแม่ → ซ่อนหมวดย่อยด้วย (trigger ทำงานต่อเป็นทอด ๆ ตามชั้น)
create function public.category_hide_children() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.active and not new.active then
    update public.categories set active = false where parent_id = new.id and active;
  end if;
  return new;
end;
$$;

create trigger categories_hide_children after update of active on public.categories
  for each row execute function public.category_hide_children();

-- สินค้าต้องอยู่ในหมวดปลายทาง (หมวดที่ไม่มีหมวดย่อย)
create function public.product_leaf_category() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.categories c where c.parent_id = new.category_id) then
    raise exception 'category_has_children';
  end if;
  return new;
end;
$$;

create trigger products_leaf_category before insert or update of category_id on public.products
  for each row execute function public.product_leaf_category();

-- ย้ายหมวด (p_parent = null → เป็นหมวดหลัก) · ไปต่อท้ายกลุ่มปลายทาง
create function public.move_category(p_id uuid, p_parent uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.categories where id = p_id) then raise exception 'category_not_found'; end if;
  if p_parent is not null and not exists (select 1 from public.categories where id = p_parent) then
    raise exception 'category_not_found';
  end if;
  update public.categories
     set parent_id = p_parent,
         sort = coalesce((select max(c.sort) + 1 from public.categories c
                           where c.parent_id is not distinct from p_parent and c.id <> p_id), 0)
   where id = p_id;
end;
$$;

-- เรียงลำดับใหม่ทีละกลุ่ม: p_featured = false → ใช้ sort (หมวดในกลุ่มเดียวกัน) · true → featured_sort
create function public.reorder_categories(p_ids uuid[], p_featured boolean default false) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if cardinality(p_ids) > 500 then raise exception 'too_many'; end if;
  -- จัดลำดับได้ทีละกลุ่ม (หมวดแม่เดียวกัน) เท่านั้น
  if not p_featured and (select count(distinct coalesce(parent_id::text, 'root'))
                           from public.categories where id = any (p_ids)) > 1 then
    raise exception 'category_mixed_groups';
  end if;
  if p_featured then
    update public.categories c set featured_sort = x.ord - 1
      from unnest(p_ids) with ordinality as x(id, ord) where c.id = x.id;
  else
    update public.categories c set sort = x.ord - 1
      from unnest(p_ids) with ordinality as x(id, ord) where c.id = x.id;
  end if;
end;
$$;

-- ส่วนลดหมวดที่มีผล: ของหมวดนั้นเอง หรือหมวดแม่ใกล้สุดที่ตั้งไว้ (> 0)
create function public.category_discount(p_category uuid) returns integer
language sql stable security definer set search_path = '' as $$
  with recursive up as (
    select c.id, c.parent_id, c.discount_percent, 1 as lvl from public.categories c where c.id = p_category
    union all
    select c.id, c.parent_id, c.discount_percent, up.lvl + 1 from public.categories c join up on c.id = up.parent_id
     where up.lvl < 10
  )
  select coalesce((select discount_percent from up where discount_percent > 0 order by lvl limit 1), 0);
$$;

-- ราคาหลังส่วนลดหมวดของแพ็กเกจ (null = ไม่ได้ส่วนลด: ไม่มีส่วนลดหมวด / เติมเกม wePAY / แอปพรีเมียม)
-- สูตรเดียวที่ทุกที่ใช้ (หน้าร้าน ตะกร้า place_order) ห้ามคำนวณซ้ำฝั่งหน้าเว็บ
create function public.category_price(p_variant uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select v.sale_price_satang - floor(v.sale_price_satang * d.pct / 100.0)::bigint
    from public.product_variants v
    join public.products p on p.id = v.product_id
    cross join lateral (select public.category_discount(p.category_id) as pct) d
   where v.id = p_variant and d.pct > 0 and v.delivery_mode <> 'provider' and v.form_template_id is null;
$$;

-- รายการแพ็กเกจที่ได้ส่วนลดหมวด (หน้าร้าน/ตะกร้าใช้แสดง ← products/clearance.ts categoryPrices)
create function public.category_price_list() returns table (variant_id uuid, percent integer, price_satang bigint)
language sql stable security definer set search_path = '' as $$
  select v.id, public.category_discount(p.category_id), public.category_price(v.id)
    from public.product_variants v
    join public.products p on p.id = v.product_id
   where v.active and public.category_price(v.id) is not null;
$$;

-- ราคาต่อชิ้นของร้านค้าปกติ (place_order) = ถูกสุดระหว่างราคาล้างสต๊อก กับ ส่วนลดหมวด (least ข้ามค่า null)
-- แอปพรีเมียม (buy_now/premium_price_for) ยังใช้ clearance_price เหมือนเดิม
create function public.store_unit_price(p_variant uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select least(public.clearance_price(p_variant), public.category_price(p_variant));
$$;

-- ---------------------------------------------------------------------
-- place_order: เหมือนฉบับล่าสุด (20261216000000_game_topup.sql) ทุกบรรทัด
-- ยกเว้นราคาต่อชิ้นเปลี่ยนจาก clearance_price → store_unit_price (รวมส่วนลดหมวด)
-- ---------------------------------------------------------------------
create or replace function public.place_order(
  p_user uuid, p_email text, p_items jsonb, p_payment_method public.payment_method,
  p_coupon_code text default null, p_idempotency_key text default null, p_hold_minutes integer default 15
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_game_test boolean := false; v_game boolean := false; v_item jsonb; v_var record; v_qty integer; v_uid text;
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
      -- เติมเกม: จ่ายด้วยยอดเงินเท่านั้น (ตัดเงินทันที ส่งต่อผู้ให้บริการได้เลย)
      if v_var.provider_sku is null or p_payment_method <> 'wallet'
         or (coalesce(v_item ->> 'provider_test', '') <> 'true' and coalesce(v_item ->> 'provider_live', '') <> 'true') then
        raise exception 'provider_unavailable';
      end if;
      if v_qty <> 1 then raise exception 'provider_quantity'; end if;
      v_game := true;
      if v_uid is null then raise exception 'player_uid_required'; end if;
      if (v_var.provider_requires_server and nullif(trim(v_item ->> 'player_server'), '') is null)
          or length(v_item ->> 'player_server') > 60 then
        raise exception 'player_server_required';
      end if;
      if coalesce(v_item ->> 'provider_test', '') = 'true' then v_game_test := true; end if;
    end if;
    if v_item ? 'renewal_of' and (v_item ->> 'renewal_of') is not null then
      if not v_var.renewable or p_user is null or not exists (
        select 1 from public.subscriptions s where s.order_item_id = (v_item ->> 'renewal_of')::uuid and s.user_id = p_user and s.variant_id = v_var.id
      ) then raise exception 'renewal_invalid'; end if;
    end if;
    v_subtotal := v_subtotal + public.store_unit_price(v_var.id) * v_qty;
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
  -- ช่องทางชำระเงินออนไลน์กำหนดขั้นต่ำ 20 บาท · เติมเกมจ่ายด้วยยอดเงินไม่มีขั้นต่ำ (แพ็กเกจ 10 บาทมีจริง)
  if v_subtotal - v_discount < 2000 and p_payment_method <> 'merchant_credit'
     and not (v_game and p_payment_method = 'wallet') then
    raise exception 'amount_too_low';
  end if;

  insert into public.orders (user_id, email, subtotal_satang, discount_satang, amount_satang, cost_satang, coupon_id,
                             payment_method, idempotency_key, is_test)
  values (p_user, lower(trim(p_email)), v_subtotal, v_discount, v_subtotal - v_discount, v_cost, v_coupon,
          p_payment_method, p_idempotency_key, v_game_test)
  returning id into v_order;

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang, player_uid, renewal_of, player_server, delivery_mode_snapshot, provider_sku, requires_delivery_login)
  select v_order, v.id, coalesce((it ->> 'quantity')::integer, 1), public.store_unit_price(v.id), coalesce(v.cost_price_satang, 0),
         nullif(trim(it ->> 'player_uid'), ''), (it ->> 'renewal_of')::uuid, nullif(trim(it ->> 'player_server'), ''), v.delivery_mode, v.provider_sku,
         v.delivery_template is not null or v.delivery_mode = 'provider'
    from jsonb_array_elements(p_items) it
    join public.product_variants v on v.id = (it ->> 'variant_id')::uuid;

  perform public.reserve_order_stock(v_order, p_hold_minutes);
  return v_order;
end;
$$;

revoke execute on function public.category_depth, public.category_height, public.move_category, public.reorder_categories,
  public.category_discount, public.category_price, public.category_price_list, public.store_unit_price
  from public, anon, authenticated;
grant execute on function public.category_depth, public.category_height, public.move_category, public.reorder_categories,
  public.category_discount, public.category_price, public.category_price_list, public.store_unit_price
  to service_role;
