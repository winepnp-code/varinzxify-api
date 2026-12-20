-- =====================================================================
-- ร้านฟอนต์ (เฉพาะหน้า /fonts เท่านั้น)
--   1) แนะนำ / ขายดี: แอดมินติ๊กที่หน้าแก้สินค้าฟอนต์ (ขายดีเติมอัตโนมัติจากยอดขายที่หน้าเว็บ)
--   2) โปรจับคู่ / ซื้อครบ 3, 4 ฟอนต์ ราคาพิเศษ: ตาราง font_deals (แอดมินตั้งที่ /admin/r/font_deals)
--      ส่วนลดคิดในฐานข้อมูลเท่านั้น: place_order() เรียก font_deal_discount() · ตะกร้าเรียกตัวเดียวกันเพื่อแสดงผล
-- place_order: เหมือนฉบับล่าสุด (20270110000000_font_license_upgrade.sql) + ส่วนลดโปรฟอนต์
-- =====================================================================

alter table public.font_details
  add column if not exists featured boolean not null default false,   -- แถว "ฟอนต์แนะนำ" หน้า /fonts
  add column if not exists bestseller boolean not null default false; -- ปักหมุดในแถว "ขายดี" (ที่เหลือเรียงตามยอดขาย)

-- ยอดส่วนลดโปรฟอนต์ของคำสั่งซื้อ (รวมอยู่ใน discount_satang แล้ว · แยกไว้ให้แอดมิน/รายงานดู)
alter table public.orders add column if not exists font_deal_satang bigint not null default 0;

/*
 * โปรฟอนต์: ซื้อฟอนต์ (คนละตัว) ประเภทสิทธิ์เดียวกันครบ qty ตัว → จ่ายราคารวม deal_price_satang หรือ ลด discount_percent %
 *   เช่น "จับคู่ 2 ฟอนต์ Commercial 199.-", "ซื้อ 3 ฟอนต์ ลด 20%"
 *   ใช้กับฟอนต์เดี่ยวเท่านั้น (ไม่รวมชุดฟอนต์ / การอัปเกรดสิทธิ์)
 */
create table public.font_deals (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 80),
  description text check (description is null or char_length(description) <= 300),
  qty smallint not null check (qty between 2 and 10),
  tier_code text not null references public.font_license_tiers (code) on update cascade,
  deal_price_satang bigint check (deal_price_satang > 0),
  discount_percent smallint check (discount_percent between 1 and 90),
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean not null default true,
  sort integer not null default 0,
  created_at timestamptz not null default now(),
  -- เลือกได้อย่างเดียว: ราคารวมพิเศษ หรือ ลดเป็น %
  check ((deal_price_satang is null) <> (discount_percent is null)),
  check (ends_at is null or starts_at is null or ends_at > starts_at)
);
create index font_deals_tier_idx on public.font_deals (tier_code) where active;
alter table public.font_deals enable row level security;
create policy "public read" on public.font_deals for select using (active or public.is_staff());

/*
 * ส่วนลดโปรฟอนต์ของรายการในตะกร้า (รูปแบบเดียวกับ p_items ของ place_order)
 *   - นับ 1 ตัวต่อบรรทัด (ฟอนต์เดียวกันซื้อหลายชิ้นไม่นับซ้ำ) · เฉพาะฟอนต์เดี่ยว แพ็กเกจที่ code ตรงประเภทสิทธิ์
 *   - แยกตามประเภทสิทธิ์ เรียงราคาจากแพงไปถูก แล้วเลือกโปรที่ลดได้มากที่สุดทีละกลุ่ม (ลูกค้าได้ประโยชน์สูงสุด)
 * คืน { discount_satang, applied: [{ deal_id, title, qty, times, saving_satang }] }
 * ← place_order() และ API cart (แสดง "โปรฟอนต์" ในตะกร้า)
 */
create or replace function public.font_deal_discount(p_items jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_tier text;
  v_prices bigint[];
  v_i integer;
  v_n integer;
  d record;
  v_best_id uuid;
  v_best_saving bigint;
  v_sum bigint;
  v_saving bigint;
  v_total bigint := 0;
  v_applied jsonb := '{}'::jsonb;
  v_key text;
begin
  if jsonb_typeof(p_items) <> 'array' then return jsonb_build_object('discount_satang', 0, 'applied', '[]'::jsonb); end if;
  for v_tier in
    select distinct pv.code
      from jsonb_array_elements(p_items) it
      join public.product_variants pv on pv.id = (it ->> 'variant_id')::uuid
      join public.products p on p.id = pv.product_id and p.kind = 'font' and p.status = 'active'
      left join public.font_details fd on fd.product_id = p.id
     where (it ->> 'font_upgrade_from') is null and not coalesce(fd.is_bundle, false)
       and exists (select 1 from public.font_deals x where x.tier_code = pv.code and x.active
                     and (x.starts_at is null or x.starts_at <= now()) and (x.ends_at is null or x.ends_at > now()))
  loop
    -- ราคาต่อฟอนต์ (1 ตัวต่อสินค้า) เรียงแพง → ถูก
    select array_agg(price order by price desc) into v_prices
      from (
        select distinct on (p.id) public.store_unit_price(pv.id) as price
          from jsonb_array_elements(p_items) it
          join public.product_variants pv on pv.id = (it ->> 'variant_id')::uuid and pv.code = v_tier and pv.active
          join public.products p on p.id = pv.product_id and p.kind = 'font' and p.status = 'active'
          left join public.font_details fd on fd.product_id = p.id
         where (it ->> 'font_upgrade_from') is null and not coalesce(fd.is_bundle, false)
         order by p.id
      ) u;
    v_n := coalesce(array_length(v_prices, 1), 0);
    v_i := 1;
    loop
      v_best_id := null;
      v_best_saving := 0;
      for d in
        select x.* from public.font_deals x
         where x.tier_code = v_tier and x.active and x.qty <= v_n - v_i + 1
           and (x.starts_at is null or x.starts_at <= now()) and (x.ends_at is null or x.ends_at > now())
      loop
        select sum(v) into v_sum from unnest(v_prices[v_i : v_i + d.qty - 1]) v;
        v_saving := case when d.deal_price_satang is not null then v_sum - d.deal_price_satang
                         else floor(v_sum * d.discount_percent / 100.0)::bigint end;
        if v_saving > v_best_saving then
          v_best_saving := v_saving;
          v_best_id := d.id;
        end if;
      end loop;
      exit when v_best_id is null;
      select * into d from public.font_deals where id = v_best_id;
      v_total := v_total + v_best_saving;
      v_key := v_best_id::text;
      v_applied := jsonb_set(v_applied, array[v_key], jsonb_build_object(
        'deal_id', v_best_id, 'title', d.title, 'qty', d.qty,
        'times', coalesce((v_applied -> v_key ->> 'times')::integer, 0) + 1,
        'saving_satang', coalesce((v_applied -> v_key ->> 'saving_satang')::bigint, 0) + v_best_saving));
      v_i := v_i + d.qty;
    end loop;
  end loop;
  return jsonb_build_object(
    'discount_satang', v_total,
    'applied', coalesce((select jsonb_agg(value) from jsonb_each(v_applied)), '[]'::jsonb));
end;
$$;
revoke all on function public.font_deal_discount(jsonb) from public, anon, authenticated;
grant execute on function public.font_deal_discount(jsonb) to service_role;

create or replace function public.place_order(
  p_user uuid, p_email text, p_items jsonb, p_payment_method public.payment_method,
  p_coupon_code text default null, p_idempotency_key text default null, p_hold_minutes integer default 15
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_game_test boolean := false; v_game boolean := false; v_item jsonb; v_var record; v_qty integer; v_uid text;
  v_subtotal bigint := 0; v_cost bigint := 0; v_vip integer; v_discount bigint := 0;
  v_coupon uuid; v_coupon_discount bigint := 0;
  v_bill bigint; v_bill_total bigint := 0; v_bill_meta jsonb;
  v_deal bigint := 0;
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

  -- โปรฟอนต์ (จับคู่/ซื้อครบ N ฟอนต์) คิดก่อน แล้ว VIP/คูปองคิดจากยอดที่เหลือ ← font_deal_discount()
  v_deal := coalesce((public.font_deal_discount(p_items) ->> 'discount_satang')::bigint, 0);
  v_discount := v_deal;
  if p_user is not null then
    v_vip := public.current_vip_discount(p_user);
    v_discount := v_deal + floor((v_subtotal - v_bill_total - v_deal) * v_vip / 100.0)::bigint;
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
                             payment_method, idempotency_key, is_test, font_deal_satang)
  values (p_user, lower(trim(p_email)), v_subtotal, v_discount, v_subtotal - v_discount, v_cost, v_coupon,
          p_payment_method, p_idempotency_key, v_game_test, v_deal)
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
