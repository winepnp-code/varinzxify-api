-- แอปพรีเมียม: แพ็กเกจแบบ "พร้อมส่ง" (instant) / "พรีออเดอร์" (preorder)
--   พร้อมส่ง  = เหมือนเดิม: ล็อกแถวแพ็กเกจ → คำขอพร้อมกันเข้าคิวตามลำดับที่ถึงฐานข้อมูล · ของไม่พอ = out_of_stock ไม่หักเงิน
--   พรีออเดอร์ = จ่ายเต็มตอนสั่ง · ไม่มีของ/มีคิวรออยู่ → รายการเป็น paid_no_stock (คิวรอของเดิม)
--               เติมสต๊อกแล้ว premium_fulfil_waiting() ส่งตามเวลาจ่าย (paid_at) คนก่อนได้ก่อน
--   กติกาคิว: premium_allocate ไม่หยิบของให้รายการที่ยังมีคนรอก่อนหน้าในแพ็กเกจเดียวกัน (กันแซงคิว)

-- ---------------------------------------------------------------------
-- 1) หยิบหน่วย (แทนฉบับ 20261223000100_premium_phase3.sql) — เพิ่มด่านคิวก่อนหยิบ
-- ---------------------------------------------------------------------
create or replace function public.premium_allocate(p_item uuid, p_need integer) returns integer
language plpgsql security definer set search_path = '' as $$
declare it record; v record; v_until timestamptz; v_ids uuid[] := '{}'; v_got uuid[]; v_set record; v_need integer;
begin
  if p_need is null or p_need <= 0 then return 0; end if;
  select i.id, i.order_id, i.variant_id into it from public.order_items i where i.id = p_item;
  select * into v from public.product_variants where id = it.variant_id;
  -- ด่านคิว: ยังมีรายการของแพ็กเกจนี้ที่จ่ายก่อนและรอของอยู่ → ให้คนก่อนได้ก่อน ไม่หยิบให้รายการนี้
  if exists (
    select 1 from public.order_items w
      join public.orders wo on wo.id = w.order_id
      join public.orders mo on mo.id = it.order_id
     where w.variant_id = it.variant_id and w.id <> it.id
       and w.delivery_note = 'paid_no_stock' and w.delivered_at is null and wo.status = 'processing'
       and (wo.paid_at, w.id) < (coalesce(mo.paid_at, now()), it.id)
  ) then return 0; end if;
  v_until := now() + make_interval(days => coalesce(v.duration_days, 0));
  v_need := p_need;
  for v_set in
    select s.id, count(*) as n
      from public.stock_sets s join public.inventory i on i.set_id = s.id and i.status = 'available'
     where s.variant_id = it.variant_id and s.status = 'active' and (s.expires_at is null or s.expires_at >= v_until)
     group by s.id, s.expires_at, s.created_at
     order by (count(*) >= p_need) desc, s.expires_at asc nulls last, s.created_at
  loop
    select coalesce(array_agg(x.id), '{}') into v_got from (
      select i.id from public.inventory i
       where i.set_id = v_set.id and i.status = 'available'
       order by i.slot nulls last, i.created_at
       limit v_need for update skip locked
    ) x;
    v_ids := v_ids || v_got;
    v_need := p_need - cardinality(v_ids);
    exit when v_need = 0;
  end loop;
  if v_need > 0 then return 0; end if;

  update public.inventory i
     set status = 'delivered', reserved_order_id = it.order_id, delivered_order_item_id = it.id,
         delivered_at = now(), reserved_until = null,
         account_expires_at = case v.expiry_mode
           when 'fixed' then (select s.expires_at from public.stock_sets s where s.id = i.set_id)
           when 'from_paid' then now() + make_interval(days => coalesce(v.duration_days, 0))
           else i.account_expires_at end
   where i.id = any(v_ids);
  insert into public.inventory_events (inventory_id, set_id, order_id, kind, note)
  select i.id, i.set_id, it.order_id, 'sold', 'ส่งหลังเงินเข้า' from public.inventory i where i.id = any(v_ids);
  return p_need;
end;
$$;

-- ---------------------------------------------------------------------
-- 2) ซื้อทันทีด้วยยอดเงิน (แทนฉบับ 20261223000100_premium_phase3.sql) — รองรับพรีออเดอร์
-- ---------------------------------------------------------------------
create or replace function public.buy_now(
  p_user uuid, p_email text, p_variant uuid, p_quantity integer, p_idempotency_key text,
  p_buyer_inputs jsonb default null, p_snapshot jsonb default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_var record; v_unit bigint; v_subtotal bigint; v_discount bigint := 0; v_payment uuid;
  v_ids uuid[] := '{}'; v_got uuid[]; v_set record; v_need integer; v_left integer; v_until timestamptz; v_item uuid;
  v_price record; v_quota integer; v_queued boolean := false;
begin
  if p_user is null then raise exception 'login_required'; end if;
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then raise exception 'idempotency_required'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 10 then raise exception 'quantity_invalid'; end if;

  -- ล็อกแถวแพ็กเกจ: คนที่กดพร้อมกันรอต่อคิวตามลำดับที่ถึงฐานข้อมูล → ตัดสต๊อกทีละคน ไม่ส่งจอซ้ำ
  select v.*, p.status as product_status, p.name as product_name into v_var
    from public.product_variants v join public.products p on p.id = v.product_id
   where v.id = p_variant for no key update of v;
  if not found or not v_var.active or v_var.product_status <> 'active' then raise exception 'variant_unavailable'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;
  if v_var.form_template_id is null or v_var.delivery_mode <> 'inventory'
     or v_var.sale_type not in ('instant', 'preorder') then
    raise exception 'not_instant';
  end if;

  -- โควตาตัวแทน (ล็อกแถวแพ็กเกจแล้ว → คำขอพร้อมกันของคนเดียวกันนับถูกต้อง)
  v_quota := public.premium_quota_left(p_user, p_variant);
  if v_quota is not null and p_quantity > v_quota then raise exception 'reseller_quota:%', v_quota; end if;

  -- พรีออเดอร์ที่มีคนรอของอยู่แล้ว → ต่อท้ายคิว ไม่หยิบของแซง
  if v_var.sale_type = 'preorder' and v_var.provider_connector_id is null
     and exists (select 1 from public.order_items w join public.orders wo on wo.id = w.order_id
                  where w.variant_id = p_variant and w.delivery_note = 'paid_no_stock'
                    and w.delivered_at is null and wo.status = 'processing') then
    v_queued := true;
  end if;

  if v_var.provider_connector_id is null and not v_queued then
    v_until := now() + make_interval(days => coalesce(v_var.duration_days, 0));
    v_need := p_quantity;
    for v_set in
      select s.id, count(*) as n
        from public.stock_sets s join public.inventory i on i.set_id = s.id and i.status = 'available'
       where s.variant_id = p_variant and s.status = 'active' and (s.expires_at is null or s.expires_at >= v_until)
       group by s.id, s.expires_at, s.created_at
       order by (count(*) >= p_quantity) desc, s.expires_at asc nulls last, s.created_at
    loop
      select coalesce(array_agg(x.id), '{}') into v_got from (
        select i.id from public.inventory i
         where i.set_id = v_set.id and i.status = 'available'
         order by i.slot nulls last, i.created_at
         limit v_need for update skip locked
      ) x;
      v_ids := v_ids || v_got;
      v_need := p_quantity - cardinality(v_ids);
      exit when v_need = 0;
    end loop;
    if v_need > 0 and v_var.sale_type = 'preorder' then
      -- พรีออเดอร์ของไม่พอ: ไม่ส่งบางส่วน ปล่อยจอที่หยิบไว้ แล้วจ่ายเต็มเพื่อเข้าคิว
      v_ids := '{}';
      v_queued := true;
    elsif v_need > 0 then
      select count(*) into v_left from public.inventory i join public.stock_sets s on s.id = i.set_id
       where i.variant_id = p_variant and i.status = 'available' and s.status = 'active'
         and (s.expires_at is null or s.expires_at >= v_until);
      raise exception 'out_of_stock:%', v_left;
    end if;
  end if;

  select * into v_price from public.premium_price_for(p_user, p_variant);
  v_unit := v_price.unit_price;
  v_subtotal := v_unit * p_quantity;
  v_discount := floor(v_subtotal * v_price.vip_percent / 100.0)::bigint;

  insert into public.orders (user_id, email, subtotal_satang, discount_satang, amount_satang, cost_satang,
                             payment_method, idempotency_key)
  values (p_user, lower(trim(p_email)), v_subtotal, v_discount, v_subtotal - v_discount,
          coalesce(v_var.cost_price_satang, 0) * p_quantity, 'wallet', p_idempotency_key)
  returning id into v_order;

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang,
                                  delivery_mode_snapshot, requires_delivery_login, snapshot, buyer_inputs)
  values (v_order, p_variant, p_quantity, v_unit, coalesce(v_var.cost_price_satang, 0), 'inventory', true,
          coalesce(p_snapshot, '{}'::jsonb) || jsonb_build_object(
            'product_name', v_var.product_name, 'variant_name', v_var.name, 'unit_price_satang', v_unit,
            'duration_days', v_var.duration_days, 'expiry_mode', v_var.expiry_mode, 'claim_days', v_var.claim_days,
            'price_tier', v_price.tier),
          p_buyer_inputs)
  returning id into v_item;

  update public.inventory set status = 'reserved', reserved_order_id = v_order where id = any(v_ids);
  insert into public.payments (order_id, method, provider, status, amount_satang)
  values (v_order, 'wallet', 'wallet', 'pending', v_subtotal - v_discount)
  returning id into v_payment;
  if not public.pay_order_with_wallet(v_order, p_user, v_payment) then raise exception 'payment_failed'; end if;

  update public.inventory i
     set account_expires_at = case v_var.expiry_mode
           when 'fixed' then (select s.expires_at from public.stock_sets s where s.id = i.set_id)
           when 'from_paid' then now() + make_interval(days => coalesce(v_var.duration_days, 0))
           else i.account_expires_at end
   where i.id = any(v_ids);
  insert into public.inventory_events (inventory_id, set_id, order_id, kind, actor_id)
  select i.id, i.set_id, v_order, 'sold', p_user from public.inventory i where i.id = any(v_ids);

  if exists (select 1 from public.inventory where id = any(v_ids) and status <> 'delivered') then
    raise exception 'delivery_failed';
  end if;
  return jsonb_build_object('order_id', v_order, 'existing', false, 'queued', v_queued);
end;
$$;

-- ---------------------------------------------------------------------
-- 6) จ่ายตรง QR/บัตร: สร้างออเดอร์รอจ่าย — ไม่จอง ไม่แตะสต๊อก (ตัดหลังเงินเข้าใน mark_order_paid)
--    ตรวจของ "ตอนนี้" ไว้ก่อนเพื่อไม่ให้ลูกค้าจ่ายเงินทั้งที่รู้อยู่แล้วว่าของไม่พอ

-- ---------------------------------------------------------------------
-- 3) จ่ายตรง QR/บัตร (แทนฉบับ 20261223000100_premium_phase3.sql) — พรีออเดอร์ไม่ต้องมีของก่อนจ่าย
-- ---------------------------------------------------------------------
create or replace function public.premium_place_direct(
  p_user uuid, p_email text, p_variant uuid, p_quantity integer, p_idempotency_key text,
  p_method public.payment_method, p_buyer_inputs jsonb default null, p_snapshot jsonb default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_var record; v_left integer; v_until timestamptz; v_price record; v_quota integer;
  v_subtotal bigint; v_discount bigint;
begin
  if p_user is null then raise exception 'login_required'; end if;
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then raise exception 'idempotency_required'; end if;
  if p_method not in ('promptpay', 'card') then raise exception 'payment_method_invalid'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 10 then raise exception 'quantity_invalid'; end if;

  select v.*, p.status as product_status, p.name as product_name into v_var
    from public.product_variants v join public.products p on p.id = v.product_id
   where v.id = p_variant for no key update of v;
  if not found or not v_var.active or v_var.product_status <> 'active' then raise exception 'variant_unavailable'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;
  if v_var.form_template_id is null or v_var.delivery_mode <> 'inventory' or v_var.sale_type not in ('instant', 'preorder') then
    raise exception 'not_instant';
  end if;
  v_quota := public.premium_quota_left(p_user, p_variant);
  if v_quota is not null and p_quantity > v_quota then raise exception 'reseller_quota:%', v_quota; end if;

  -- พร้อมส่ง: ตรวจของตอนนี้ก่อนให้จ่าย · พรีออเดอร์จ่ายได้เลย (เงินเข้าแล้ว mark_order_paid ส่งหรือเข้าคิวเอง)
  if v_var.provider_connector_id is null and v_var.sale_type = 'instant' then
    v_until := now() + make_interval(days => coalesce(v_var.duration_days, 0));
    select count(*) into v_left from public.inventory i join public.stock_sets s on s.id = i.set_id
     where i.variant_id = p_variant and i.status = 'available' and s.status = 'active'
       and (s.expires_at is null or s.expires_at >= v_until);
    if v_left < p_quantity then raise exception 'out_of_stock:%', v_left; end if;
  end if;

  select * into v_price from public.premium_price_for(p_user, p_variant);
  v_subtotal := v_price.unit_price * p_quantity;
  v_discount := floor(v_subtotal * v_price.vip_percent / 100.0)::bigint;

  -- reserved_until = เวลาให้จ่าย (QR หมดอายุพร้อมกัน) · ไม่มีหน่วยถูกจอง
  insert into public.orders (user_id, email, subtotal_satang, discount_satang, amount_satang, cost_satang,
                             payment_method, idempotency_key, reserved_until)
  values (p_user, lower(trim(p_email)), v_subtotal, v_discount, v_subtotal - v_discount,
          coalesce(v_var.cost_price_satang, 0) * p_quantity, p_method, p_idempotency_key, now() + interval '15 minutes')
  returning id into v_order;

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang,
                                  delivery_mode_snapshot, requires_delivery_login, snapshot, buyer_inputs)
  values (v_order, p_variant, p_quantity, v_price.unit_price, coalesce(v_var.cost_price_satang, 0), 'inventory', true,
          coalesce(p_snapshot, '{}'::jsonb) || jsonb_build_object(
            'product_name', v_var.product_name, 'variant_name', v_var.name, 'unit_price_satang', v_price.unit_price,
            'duration_days', v_var.duration_days, 'expiry_mode', v_var.expiry_mode, 'claim_days', v_var.claim_days,
            'price_tier', v_price.tier),
          p_buyer_inputs);
  return jsonb_build_object('order_id', v_order, 'existing', false);
end;
$$;

-- ---------------------------------------------------------------------
-- 2) ต่ออายุจอเดิมด้วยยอดเงิน (ธุรกรรมเดียว + idempotency key)
--    ต่อได้เมื่อ: เป็นเจ้าของ · แพ็กเกจเปิดต่ออายุและมีระยะเวลา · ชุดยังเปิดและใช้ได้ถึงวันใหม่

-- ---------------------------------------------------------------------
-- 4) ลำดับคิวของรายการที่รอของ (1 = คนถัดไปที่จะได้) · ไม่ได้รอ = null
--    เรียงตามเวลาจ่าย (paid_at) แล้วตาม id ให้ผลคงที่เมื่อจ่ายในเวลาเดียวกัน
-- ---------------------------------------------------------------------
create function public.premium_queue_position(p_item uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select (select count(*)::integer from public.order_items w join public.orders wo on wo.id = w.order_id
           where w.variant_id = me.variant_id and w.delivery_note = 'paid_no_stock'
             and w.delivered_at is null and wo.status = 'processing'
             and (wo.paid_at, w.id) <= (mo.paid_at, me.id))
    from public.order_items me join public.orders mo on mo.id = me.order_id
   where me.id = p_item and me.delivery_note = 'paid_no_stock' and me.delivered_at is null and mo.status = 'processing';
$$;
revoke execute on function public.premium_queue_position(uuid) from public, anon, authenticated;
grant execute on function public.premium_queue_position(uuid) to service_role;
