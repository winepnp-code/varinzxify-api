-- =====================================================================
-- ระบบ "ดันสินค้าค้างสต๊อก" (stock_push)
--
-- กติกา: ของที่เติมเข้าวันไหน ถ้าขายไม่หมดภายในเที่ยงคืนของวันนั้น (เวลาไทย)
--        ชิ้นที่เหลือ = "ค้างสต๊อก"
--   - โหมด inventory (รหัส/บัญชีทีละชิ้น): นับชิ้นที่ยังว่าง และเติมก่อนเที่ยงคืนวันนี้ (inventory.created_at)
--   - โหมด manual/provider (ตัวนับ stock_counter): ถ้าเติมครั้งล่าสุด (restocked_at) ก่อนเที่ยงคืนวันนี้
--     ของที่เหลือทั้งหมดนับว่าค้าง (ตัวนับไม่รู้ว่าชิ้นไหนเข้าเมื่อไร)
--   ค้างตั้งแต่ min_units ชิ้นขึ้นไป → แจ้งหลังบ้าน (Dashboard + ป้ายเมนู)
--   และถ้าเปิด enabled → หน้าร้านขึ้น Section แนะนำ + ป้าย + ลดราคาอัตโนมัติ discount_percent
--
-- ใช้โดย:
--   clearance_list()       ← API products (ราคา/ป้าย/Section), cart (ยอดตะกร้า), admin worklist (แจ้งเตือน)
--   clearance_price()      ← place_order (ราคาจริงตอนสั่งซื้อ ให้ตรงกับที่หน้าเว็บแสดง)
-- ตั้งค่าได้ที่หลังบ้าน /admin/settings/stock_push
-- =====================================================================

-- เวลาเติมสต๊อกครั้งล่าสุด (เฉพาะแพ็กเกจที่ใช้ตัวนับ stock_counter)
alter table public.product_variants add column if not exists restocked_at timestamptz;

create or replace function public.variant_track_restock() returns trigger
language plpgsql set search_path = '' as $$
begin
  if coalesce(new.stock_counter, 0) > coalesce(old.stock_counter, 0) then
    new.restocked_at := now();
  end if;
  return new;
end;
$$;
drop trigger if exists variant_track_restock on public.product_variants;
create trigger variant_track_restock before update of stock_counter on public.product_variants
  for each row execute function public.variant_track_restock();

-- ค่าตั้งเริ่มต้น (แก้ได้ในหลังบ้าน)
insert into public.store_settings (key, value, is_public) values
  ('stock_push', '{
    "enabled": true,
    "min_units": 5,
    "discount_percent": 10,
    "title": "ของพร้อมส่ง จัดเต็ม",
    "subtitle": "พร้อมส่งทันที ราคาพิเศษช่วงนี้",
    "badge": "พร้อมส่งทันที",
    "max_items": 8
  }', true)
on conflict (key) do nothing;

-- Section หน้าแรก (ต่อจากสินค้าแนะนำ)
insert into public.site_sections (key, enabled, sort) values ('clearance', true, 8)
on conflict (key) do nothing;

/* รายการแพ็กเกจที่ค้างสต๊อก
   p_variant = ดูเฉพาะแพ็กเกจเดียว (ใช้ตอนสั่งซื้อ) / null = ทั้งหมด
   live = เปิดดันหน้าร้านอยู่ (enabled) → ใช้ราคา price_satang จริง */
create or replace function public.clearance_list(p_variant uuid default null)
returns table (variant_id uuid, product_id uuid, stuck_units integer, available integer,
               percent integer, price_satang bigint, live boolean)
language sql stable security definer set search_path = '' as $$
  with cfg as (
    select coalesce((s.value ->> 'enabled')::boolean, true) as enabled,
           greatest(coalesce((s.value ->> 'min_units')::integer, 5), 1) as min_units,
           least(greatest(coalesce((s.value ->> 'discount_percent')::integer, 0), 0), 90) as pct,
           -- เที่ยงคืนวันนี้ตามเวลาไทย (UTC+7 ไม่มีเวลาออมแสง)
           ((date_trunc('day', (now() at time zone 'UTC') + interval '7 hours') - interval '7 hours') at time zone 'UTC') as midnight
      from (select coalesce((select value from public.store_settings where key = 'stock_push'), '{}'::jsonb) as value) s
  ),
  stock as (
    select v.id, v.product_id, v.sale_price_satang, v.cost_price_satang,
           case when v.delivery_mode = 'inventory' then
                  (select count(*) from public.inventory i
                    where i.variant_id = v.id and i.status = 'available' and i.created_at < cfg.midnight)::integer
                when v.stock_counter is not null and coalesce(v.restocked_at, '-infinity'::timestamptz) < cfg.midnight then
                  v.stock_counter
                else 0 end as stuck,
           case when v.delivery_mode = 'inventory' then
                  (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'available')::integer
                else coalesce(v.stock_counter, 0) end as avail
      from public.product_variants v
      join public.products p on p.id = v.product_id
      cross join cfg
     where v.active and p.status = 'active' and v.sale_type = 'instant'
       and (p_variant is null or v.id = p_variant)
  )
  select s.id, s.product_id, s.stuck, s.avail, cfg.pct,
         -- ลดตาม % แต่ไม่ต่ำกว่าต้นทุน (ไม่ขายขาดทุน) และไม่เกินราคาเดิม
         least(s.sale_price_satang,
               greatest(s.sale_price_satang - floor(s.sale_price_satang * cfg.pct / 100.0)::bigint,
                        coalesce(s.cost_price_satang, 1), 1)),
         cfg.enabled
    from stock s cross join cfg
   where s.stuck >= cfg.min_units;
$$;

/* ราคาขายจริงของแพ็กเกจ ณ ตอนนี้ (ลดอัตโนมัติถ้าค้างสต๊อกและเปิดระบบอยู่) */
create or replace function public.clearance_price(p_variant uuid)
returns bigint language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select c.price_satang from public.clearance_list(p_variant) c where c.live),
    (select v.sale_price_satang from public.product_variants v where v.id = p_variant)
  );
$$;

/* สร้างคำสั่งซื้อ (เหมือนเดิมใน init.sql) เปลี่ยนแค่ราคาต่อชิ้น → clearance_price() */
create or replace function public.place_order(
  p_user uuid, p_email text, p_items jsonb, p_payment_method public.payment_method,
  p_coupon_code text default null, p_idempotency_key text default null, p_hold_minutes integer default 15
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_item jsonb; v_var record; v_qty integer; v_uid text;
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
  for v_item in select * from jsonb_array_elements(p_items) loop
    select v.*, p.requires_uid, p.status as product_status into v_var
      from public.product_variants v join public.products p on p.id = v.product_id
     where v.id = (v_item ->> 'variant_id')::uuid and v.active;
    if not found or v_var.product_status <> 'active' then raise exception 'variant_unavailable:%', v_item ->> 'variant_id'; end if;
    v_qty := coalesce((v_item ->> 'quantity')::integer, 1);
    if v_qty < 1 or v_qty > 10 then raise exception 'quantity_invalid'; end if;
    v_uid := nullif(trim(v_item ->> 'player_uid'), '');
    if v_var.requires_uid and v_uid is null then raise exception 'player_uid_required:%', v_var.id; end if;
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
                             payment_method, idempotency_key)
  values (p_user, lower(trim(p_email)), v_subtotal, v_discount, v_subtotal - v_discount, v_cost, v_coupon,
          p_payment_method, p_idempotency_key)
  returning id into v_order;

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang, player_uid, renewal_of)
  select v_order, v.id, coalesce((it ->> 'quantity')::integer, 1), public.clearance_price(v.id), coalesce(v.cost_price_satang, 0),
         nullif(trim(it ->> 'player_uid'), ''), (it ->> 'renewal_of')::uuid
    from jsonb_array_elements(p_items) it
    join public.product_variants v on v.id = (it ->> 'variant_id')::uuid;

  perform public.reserve_order_stock(v_order, p_hold_minutes);
  return v_order;
end;
$$;

/* ป้ายตัวเลขเมนูหลังบ้าน: เพิ่มคิว stuck_stock (เปลี่ยนชนิดผลลัพธ์ → ต้อง drop ก่อน) */
drop function if exists public.admin_worklist_counts();
create function public.admin_worklist_counts()
returns table (slips bigint, topups bigint, reviews bigint, redemptions bigint, tickets bigint, claims bigint,
               to_deliver bigint, made_to_order bigint, preorder bigint, low_stock bigint, stuck_stock bigint)
language sql stable security definer set search_path = '' as $$
  select
    (select count(*) from public.payment_slips where status = 'pending'),
    (select count(*) from public.wallet_topups where status = 'pending'),
    (select count(*) from public.reviews where status = 'pending'),
    (select count(*) from public.redemptions where status = 'pending'),
    (select count(*) from public.support_tickets t
      where t.status = 'open' and not exists (select 1 from public.warranty_claims c where c.ticket_id = t.id)),
    (select count(*) from public.warranty_claims where status in ('submitted', 'reviewing')),
    (select count(*) from public.order_items i join public.orders o on o.id = i.order_id
      where o.status = 'processing' and i.delivered_at is null),
    (select count(*) from public.order_items i join public.orders o on o.id = i.order_id
      where o.status = 'processing' and i.delivered_at is null and i.delivery_note = 'made_to_order'),
    (select count(*) from public.order_items i join public.orders o on o.id = i.order_id
      where o.status = 'processing' and i.delivered_at is null and i.delivery_note = 'preorder'),
    (select count(*) from public.product_variants v join public.products p on p.id = v.product_id
      where v.active and p.status in ('active', 'out_of_stock') and v.sale_type <> 'made_to_order'
        and coalesce(case when v.delivery_mode = 'inventory'
                          then (select count(*) from public.inventory x where x.variant_id = v.id and x.status = 'available')::integer
                          else v.stock_counter end, 2147483647) <= v.low_stock_threshold),
    (select count(*) from public.clearance_list(null));
$$;

revoke execute on function public.clearance_list, public.clearance_price, public.place_order, public.admin_worklist_counts
  from public, anon, authenticated;
