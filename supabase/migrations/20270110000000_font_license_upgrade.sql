-- =====================================================================
-- อัปเกรดสิทธิ์ฟอนต์ (เช่น Personal → Commercial) จ่ายแค่ส่วนต่าง
--   คลังฟอนต์ /account/fonts → POST /cart { variant_id, upgrade_license_id } (modules/cart)
--   → place_order() คิดราคาส่วนต่างด้วย font_upgrade_price() (ห้ามเชื่อราคาจากหน้าเว็บ)
--   → จ่ายแล้ว issue_font_licenses() ออกใบใหม่ (upgraded_from) และใบเดิมเป็น upgraded
-- place_order / issue_font_licenses: เหมือนฉบับล่าสุด (20270108000100_wepay_billpay.sql / 20270109000000_font_store.sql)
--   + ช่อง font_upgrade_from
-- =====================================================================

-- ใบเดิมที่จะอัปเกรด (ตะกร้า → รายการสั่งซื้อ)
alter table public.cart_items add column if not exists font_upgrade_from uuid references public.font_licenses (id) on delete cascade;
alter table public.order_items add column if not exists font_upgrade_from uuid references public.font_licenses (id);
-- ใบใหม่จากการอัปเกรด ชี้กลับไปใบเดิม
alter table public.font_licenses add column if not exists upgraded_from uuid references public.font_licenses (id);

-- ตะกร้า: แพ็กเกจเดียวกันใส่ได้ทั้งแบบซื้อปกติ และแบบอัปเกรดจากใบต่างๆ (คนละบรรทัด)
alter table public.cart_items drop constraint if exists cart_items_cart_id_variant_id_player_uid_player_server_key;
create unique index if not exists cart_items_line_key on public.cart_items
  (cart_id, variant_id, player_uid, player_server, coalesce(font_upgrade_from, '00000000-0000-0000-0000-000000000000'::uuid));

/*
 * ราคาอัปเกรด = max(0, ราคาสิทธิ์ใหม่ตอนนี้ − ยอดที่จ่ายไปแล้วของใบเดิม)
 * ใบต้องเป็นของผู้ซื้อ ยังใช้งานได้ แพ็กเกจเป็นของฟอนต์เดียวกัน และประเภทสิทธิ์ใหม่ต้องสูงกว่าเดิม (rank)
 * ← place_order() และ API cart (แสดงราคาในตะกร้า)
 */
create or replace function public.font_upgrade_price(p_license uuid, p_variant uuid, p_user uuid) returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare
  l public.font_licenses%rowtype;
  v_product uuid;
  v_rank integer;
  v_old_rank integer;
begin
  select * into l from public.font_licenses where id = p_license;
  if not found or p_user is null or l.user_id is distinct from p_user or l.status <> 'active' then
    raise exception 'font_upgrade_invalid';
  end if;
  select pv.product_id, t.rank into v_product, v_rank
    from public.product_variants pv
    join public.font_license_tiers t on t.code = pv.code and t.active
   where pv.id = p_variant and pv.active;
  if not found or v_product <> l.product_id then raise exception 'font_upgrade_invalid'; end if;
  v_old_rank := coalesce((l.tier_snapshot ->> 'rank')::integer,
                         (select t.rank from public.font_license_tiers t where t.code = l.tier_code), 0);
  if v_rank <= v_old_rank then raise exception 'font_upgrade_lower'; end if;
  return greatest(public.store_unit_price(p_variant) - l.paid_satang, 0);
end;
$$;
revoke all on function public.font_upgrade_price(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.font_upgrade_price(uuid, uuid, uuid) to service_role;

create or replace function public.place_order(
  p_user uuid, p_email text, p_items jsonb, p_payment_method public.payment_method,
  p_coupon_code text default null, p_idempotency_key text default null, p_hold_minutes integer default 15
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_game_test boolean := false; v_game boolean := false; v_item jsonb; v_var record; v_qty integer; v_uid text;
  v_subtotal bigint := 0; v_cost bigint := 0; v_vip integer; v_discount bigint := 0;
  v_coupon uuid; v_coupon_discount bigint := 0;
  v_bill bigint; v_bill_total bigint := 0; v_bill_meta jsonb;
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
    -- จ่ายบิล (wePAY billpay): ยอดบิลที่ลูกค้ากรอก + ค่าบริการ (ราคาแพ็กเกจ) · ยอดบิลต้องอยู่ในช่วงที่ wePAY รับ
    v_bill := null;
    if v_var.delivery_mode = 'provider' and v_var.provider_sku like 'wepay.billpay.%' then
      v_bill := (v_item ->> 'bill_amount_satang')::bigint;
      select g.bill into v_bill_meta from public.game_topup_games g
       where g.type = 'billpay' and g.company_id = split_part(v_var.provider_sku, '.', 3);
      if v_bill is null or v_bill <= 0 or v_bill_meta is null
         or v_bill < round(coalesce((v_bill_meta ->> 'min')::numeric, 0) * 100)
         or v_bill > round(coalesce((v_bill_meta ->> 'max')::numeric, 0) * 100) then
        raise exception 'bill_amount_invalid';
      end if;
      if jsonb_typeof(coalesce(v_item -> 'bill_refs', '{}'::jsonb)) <> 'object'
         or length(coalesce(v_item -> 'bill_refs', '{}'::jsonb)::text) > 300 then
        raise exception 'bill_refs_invalid';
      end if;
      v_bill_total := v_bill_total + v_bill;
      v_subtotal := v_subtotal + v_bill;
      v_cost := v_cost + v_bill;
    elsif v_item ? 'bill_amount_satang' then
      raise exception 'bill_amount_invalid';
    end if;
    if v_item ? 'renewal_of' and (v_item ->> 'renewal_of') is not null then
      if not v_var.renewable or p_user is null or not exists (
        select 1 from public.subscriptions s where s.order_item_id = (v_item ->> 'renewal_of')::uuid and s.user_id = p_user and s.variant_id = v_var.id
      ) then raise exception 'renewal_invalid'; end if;
    end if;
    -- อัปเกรดสิทธิ์ฟอนต์: จ่ายแค่ส่วนต่าง (ราคาสิทธิ์ใหม่ − ที่จ่ายไปแล้ว) คิดในฐานข้อมูลเท่านั้น
    if (v_item ->> 'font_upgrade_from') is not null then
      if v_qty <> 1 then raise exception 'quantity_invalid'; end if;
      v_subtotal := v_subtotal + public.font_upgrade_price((v_item ->> 'font_upgrade_from')::uuid, v_var.id, p_user);
    else
      v_subtotal := v_subtotal + public.store_unit_price(v_var.id) * v_qty;
    end if;
    v_cost := v_cost + coalesce(v_var.cost_price_satang, 0) * v_qty;
  end loop;

  if p_user is not null then
    v_vip := public.current_vip_discount(p_user);
    v_discount := floor((v_subtotal - v_bill_total) * v_vip / 100.0)::bigint;
  end if;
  if p_coupon_code is not null and length(trim(p_coupon_code)) > 0 then
    select e.coupon_id, e.discount_satang into v_coupon, v_coupon_discount
      from public.evaluate_coupon(p_coupon_code, p_user, v_subtotal - v_bill_total - v_discount) e;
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

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang, player_uid, renewal_of, player_server, delivery_mode_snapshot, provider_sku, requires_delivery_login, bill_amount_satang, bill_refs, font_upgrade_from)
  select v_order, v.id, coalesce((it ->> 'quantity')::integer, 1),
         case when (it ->> 'font_upgrade_from') is not null
              then public.font_upgrade_price((it ->> 'font_upgrade_from')::uuid, v.id, p_user)
              else public.store_unit_price(v.id) + coalesce((it ->> 'bill_amount_satang')::bigint, 0) end,
         coalesce(v.cost_price_satang, 0) + coalesce((it ->> 'bill_amount_satang')::bigint, 0),
         nullif(trim(it ->> 'player_uid'), ''), (it ->> 'renewal_of')::uuid, nullif(trim(it ->> 'player_server'), ''), v.delivery_mode, v.provider_sku,
         v.delivery_template is not null or v.delivery_mode = 'provider',
         (it ->> 'bill_amount_satang')::bigint, case when it ? 'bill_amount_satang' then coalesce(it -> 'bill_refs', '{}'::jsonb) end,
         (it ->> 'font_upgrade_from')::uuid
    from jsonb_array_elements(p_items) it
    join public.product_variants v on v.id = (it ->> 'variant_id')::uuid;

  perform public.reserve_order_stock(v_order, p_hold_minutes);
  return v_order;
end;
$$;

create or replace function public.issue_font_licenses(p_order uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  r record;
  f record;
  v_tier public.font_license_tiers%rowtype;
  v_ready boolean;
  v_fonts integer;
  v_new integer := 0;
  v_rows integer;
  n integer;
  v_old public.font_licenses%rowtype;
  v_id uuid;
begin
  select * into v_order from public.orders where id = p_order for update;
  if not found or v_order.paid_at is null or v_order.status not in ('paid', 'processing', 'delivered') then
    return 0;
  end if;

  for r in
    select i.id, i.quantity, i.font_upgrade_from, i.unit_price_satang, i.delivered_at, i.delivery_note,
           v.code as tier_code, p.id as product_id, coalesce(d.is_bundle, false) as is_bundle
      from public.order_items i
      join public.product_variants v on v.id = i.variant_id
      join public.products p on p.id = v.product_id
      left join public.font_details d on d.product_id = p.id
     where i.order_id = p_order and p.kind = 'font'
       and (i.delivery_note is null or i.delivery_note = 'font_license_issued')
     for update of i
  loop
    select * into v_tier from public.font_license_tiers where code = r.tier_code;
    if not found then continue; end if;
    -- อัปเกรดสิทธิ์: ใบเดิม (ชื่อผู้ถือ + ยอดที่จ่ายสะสม ยกมาใบใหม่)
    v_old := null;
    if r.font_upgrade_from is not null then
      select * into v_old from public.font_licenses where id = r.font_upgrade_from;
    end if;

    v_ready := true;
    v_fonts := 0;
    for f in
      select x.font_id, fd.file_path,
             count(*) over () as total
        from (
          select r.product_id as font_id, 0 as sort where not r.is_bundle
          union all
          select b.font_id, b.sort from public.font_bundle_items b where r.is_bundle and b.bundle_id = r.product_id
        ) x
        left join public.font_details fd on fd.product_id = x.font_id
       order by x.sort
    loop
      v_fonts := v_fonts + 1;
      if f.file_path is null then v_ready := false; end if;
      for n in 1..r.quantity loop
        insert into public.font_licenses (
          license_no, order_id, order_item_id, seq, user_id, email, product_id, bundle_id,
          tier_code, tier_snapshot, paid_satang, upgraded_from, holder_name, holder_locked_at
        ) values (
          'VZF-' || to_char(now() at time zone 'Asia/Bangkok', 'YYYY') || '-'
            || lpad(nextval('public.font_license_seq')::text, 6, '0'),
          p_order, r.id, n, v_order.user_id, v_order.email, f.font_id,
          case when r.is_bundle then r.product_id end,
          v_tier.code,
          jsonb_build_object(
            'name', v_tier.name, 'emoji', v_tier.emoji, 'audience', v_tier.audience,
            'usage', v_tier.usage, 'conditions', v_tier.conditions, 'devices', v_tier.devices,
            'rank', v_tier.rank
          ),
          case when v_old.id is not null then v_old.paid_satang + r.unit_price_satang else r.unit_price_satang / f.total end,
          v_old.id, v_old.holder_name, v_old.holder_locked_at
        )
        on conflict (order_item_id, product_id, seq) do nothing
        returning id into v_id;
        get diagnostics v_rows = row_count;
        -- ใบเดิมถูกแทนที่ → หน้าตรวจสอบแสดง "อัปเกรดแล้ว" พร้อมเลขใบใหม่ · โหลดไฟล์ด้วยใบเดิมไม่ได้แล้ว
        if v_rows > 0 and v_old.id is not null then
          update public.font_licenses set status = 'upgraded', upgraded_to = v_id
           where id = v_old.id and status = 'active';
        end if;
        v_new := v_new + v_rows;
      end loop;
    end loop;

    if v_fonts > 0 and v_ready and r.delivered_at is null then
      update public.order_items set delivered_at = now(), delivery_note = 'font_license_issued' where id = r.id;
    end if;
  end loop;

  if v_order.status in ('paid', 'processing')
     and not exists (select from public.order_items where order_id = p_order and delivered_at is null) then
    update public.orders set status = 'delivered', delivered_at = now() where id = p_order;
  end if;

  if v_new > 0 and v_order.user_id is not null then
    insert into public.notifications (user_id, type, title, body, link)
      values (v_order.user_id, 'order', 'ใบอนุญาตฟอนต์พร้อมแล้ว',
              'ดาวน์โหลดไฟล์ฟอนต์และใบรับรองสิทธิ์ได้ที่คลังฟอนต์ของฉัน', '/account/fonts');
  end if;
  return v_new;
end;
$$;
