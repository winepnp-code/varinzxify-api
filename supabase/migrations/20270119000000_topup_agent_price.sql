-- =====================================================================
-- ราคาตัวแทนของเติมเกม / เติมเงินมือถือ / บัตร (wePAY)
--   กฎ: topup_pricing.agent_markup_* → ราคาตัวแทน = ทุนจริง + กำไรตัวแทน (ไม่เกินราคาปลีก ไม่ต่ำกว่าทุน)
--   คำนวณที่ src/modules/game-topup/topup-pricing.ts agentPrice() แล้วเก็บใน product_variants.reseller_price_satang
--   ตัดเงินจริงที่ place_order ด้านล่าง
-- =====================================================================

-- ว่างทั้งคู่ = ไม่มีราคาตัวแทน (ตัวแทนจ่ายราคาปลีก)
alter table public.topup_pricing
  add column agent_markup_percent numeric(6, 2) check (agent_markup_percent between 0 and 300),
  add column agent_markup_baht numeric(10, 2) check (agent_markup_baht between 0 and 10000);

-- ราคาที่เจ้าของเลือก (2026-12-25) เติมเงินมือถือ: ปลีก = หน้าบัตร + 2 บาท · ตัวแทน = ทุนจริง + 1 บาท (แก้ได้ที่กฎกำไรในหลังบ้าน)
update public.topup_pricing
   set mode = 'face_plus', markup_percent = 0, markup_baht = 2, round = 'none', cap_at_face = false,
       agent_markup_percent = null, agent_markup_baht = 1, updated_at = now()
 where type = 'mtopup' and company_id = '*';

-- ราคาตัวแทนของผู้ซื้อคนนี้ · null = ไม่ใช่ตัวแทน / ไม่ได้ตั้ง / ไม่ใช่สินค้า wePAY / จ่ายบิล
create function public.topup_agent_price(p_user uuid, p_variant uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select least(greatest(v.reseller_price_satang, coalesce(v.cost_price_satang, 0)), public.store_unit_price(v.id))
    from public.product_variants v
   where v.id = p_variant and v.delivery_mode = 'provider' and v.reseller_price_satang is not null
     and v.provider_sku like 'wepay.%' and v.provider_sku not like 'wepay.billpay.%'
     and public.is_reseller(p_user);
$$;
revoke all on function public.topup_agent_price(uuid, uuid) from public, anon, authenticated;
grant execute on function public.topup_agent_price(uuid, uuid) to service_role;

-- เหมือนเดิมทุกอย่าง (20270112000000_font_deals.sql) เพิ่มแค่ราคาตัวแทน (ไม่ลด VIP/คูปองซ้ำ)
-- และงดส่วนลด VIP กับเติมเงินมือถือ (กำไรต่อรายการน้อยกว่าส่วนลด VIP ร้านจะขาดทุน) · คูปองยังใช้ได้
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
  v_agent bigint; v_agent_total bigint := 0; v_no_vip bigint := 0;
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
      -- เติมเงิน wePAY: ตัวแทนจ่ายราคาตัวแทน · คนอื่น/สินค้าอื่น = ราคาปลีกเดิม
      v_agent := public.topup_agent_price(p_user, v_var.id);
      v_agent_total := v_agent_total + coalesce(v_agent, 0) * v_qty;
      if v_agent is not null then
        v_no_vip := v_no_vip + v_agent * v_qty;
      elsif v_var.provider_sku like 'wepay.mtopup.%' then
        v_no_vip := v_no_vip + public.store_unit_price(v_var.id) * v_qty;
      end if;
      v_subtotal := v_subtotal + coalesce(v_agent, public.store_unit_price(v_var.id)) * v_qty;
    end if;
    v_cost := v_cost + coalesce(v_var.cost_price_satang, 0) * v_qty;
  end loop;

  -- โปรฟอนต์ (จับคู่/ซื้อครบ N ฟอนต์) คิดก่อน แล้ว VIP/คูปองคิดจากยอดที่เหลือ ← font_deal_discount()
  v_deal := coalesce((public.font_deal_discount(p_items) ->> 'discount_satang')::bigint, 0);
  v_discount := v_deal;
  if p_user is not null then
    v_vip := public.current_vip_discount(p_user);
    v_discount := v_deal + floor((v_subtotal - v_bill_total - v_no_vip - v_deal) * v_vip / 100.0)::bigint;
  end if;
  if p_coupon_code is not null and length(trim(p_coupon_code)) > 0 then
    select e.coupon_id, e.discount_satang into v_coupon, v_coupon_discount
      from public.evaluate_coupon(p_coupon_code, p_user, v_subtotal - v_bill_total - v_agent_total - v_discount) e;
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
              else coalesce(public.topup_agent_price(p_user, v.id), public.store_unit_price(v.id)) + coalesce((it ->> 'bill_amount_satang')::bigint, 0) end,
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
