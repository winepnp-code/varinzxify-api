-- =====================================================================
-- จ่ายบิลผ่าน wePAY (billpay) — ประเภทที่ 4 ต่อจาก เติมเกม/เติมเงินมือถือ/บัตร
--   เปิดเฉพาะบิลสาธารณูปโภค + เน็ต/มือถือรายเดือน/ทีวี/ทางด่วน (รายชื่อใน wepay.client.ts BILL_ALLOWED)
--   ไม่รับบัตรเครดิต/สินเชื่อ/ประกัน (เสี่ยงฟอกเงิน) และบิลที่ wePAY บังคับบาร์โค้ด
--
--   สินค้า 1 ชิ้นต่อผู้ให้บริการบิล (kind = 'bill') · แพ็กเกจเดียว sku = wepay.billpay.<รหัส>.0
--   ราคาแพ็กเกจ = ค่าบริการของร้าน · ลูกค้ากรอกยอดบิลเอง → ราคาต่อรายการ = ยอดบิล + ค่าบริการ
--   ส่วนลด VIP/คูปอง คิดจากค่าบริการเท่านั้น (ยอดบิลต้องส่งต่อเต็มจำนวน ร้านไม่ขาดทุน)
--   ส่งต่อ: คิว game_delivery_jobs เดิม (game-provider.ts อ่านยอด/เลขอ้างอิงจาก order_items) · ล้มเหลว = คืนเงินเต็มเหมือนเดิม
-- โค้ด: src/modules/game-topup/ (README.md)
-- =====================================================================

-- ประเภทใหม่ในตารางของ wePAY
alter table public.game_topup_games drop constraint if exists game_topup_games_type_check;
alter table public.game_topup_games add constraint game_topup_games_type_check
  check (type in ('gtopup', 'mtopup', 'cashcard', 'billpay'));
alter table public.wepay_rates drop constraint if exists wepay_rates_type_check;
alter table public.wepay_rates add constraint wepay_rates_type_check
  check (type in ('gtopup', 'mtopup', 'cashcard', 'billpay'));
alter table public.topup_pricing drop constraint if exists topup_pricing_type_check;
alter table public.topup_pricing add constraint topup_pricing_type_check
  check (type in ('gtopup', 'mtopup', 'cashcard', 'billpay'));

-- ข้อมูลบิลจาก wePAY: { refs: [{ key, name }], min, max, fee, info } (ใช้ตรวจก่อนรับเงิน)
alter table public.game_topup_games add column if not exists bill jsonb;

-- ยอดบิล + เลขอ้างอิงที่ 2/3 ต่อรายการ (เลขอ้างอิงที่ 1 อยู่ใน player_uid เหมือนเบอร์มือถือ)
alter table public.order_items
  add column if not exists bill_amount_satang bigint check (bill_amount_satang is null or bill_amount_satang > 0),
  add column if not exists bill_refs jsonb;

-- กฎกำไรเริ่มต้น: ค่าธรรมเนียม wePAY + ค่าบริการร้าน 10 บาท (แก้ได้ในหลังบ้าน)
insert into public.topup_pricing (type, company_id, mode, markup_percent, markup_baht, round, cap_at_face)
values ('billpay', '*', 'face_plus', 0, 10, 'none', false)
on conflict do nothing;

-- ช่องทางขายใหม่ (ค่าเริ่มต้นปิด จนกว่าแอดมินเปิดที่ /admin/settings/channels)
update public.store_settings
   set value = value || '{"bills": false}'::jsonb
 where key = 'channels' and not (value ? 'bills');

-- ---------------------------------------------------------------------
-- place_order: เหมือนฉบับล่าสุด (20270106000000_category_tree.sql) + รายการจ่ายบิล
-- ---------------------------------------------------------------------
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
    v_subtotal := v_subtotal + public.store_unit_price(v_var.id) * v_qty;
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

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang, player_uid, renewal_of, player_server, delivery_mode_snapshot, provider_sku, requires_delivery_login, bill_amount_satang, bill_refs)
  select v_order, v.id, coalesce((it ->> 'quantity')::integer, 1),
         public.store_unit_price(v.id) + coalesce((it ->> 'bill_amount_satang')::bigint, 0),
         coalesce(v.cost_price_satang, 0) + coalesce((it ->> 'bill_amount_satang')::bigint, 0),
         nullif(trim(it ->> 'player_uid'), ''), (it ->> 'renewal_of')::uuid, nullif(trim(it ->> 'player_server'), ''), v.delivery_mode, v.provider_sku,
         v.delivery_template is not null or v.delivery_mode = 'provider',
         (it ->> 'bill_amount_satang')::bigint, case when it ? 'bill_amount_satang' then coalesce(it -> 'bill_refs', '{}'::jsonb) end
    from jsonb_array_elements(p_items) it
    join public.product_variants v on v.id = (it ->> 'variant_id')::uuid;

  perform public.reserve_order_stock(v_order, p_hold_minutes);
  return v_order;
end;
$$;

-- ---------------------------------------------------------------------
-- ข้อความแจ้งเตือน/คืนเงิน: เพิ่มชนิด bill = "จ่ายบิล" (ส่วนอื่นเหมือนเดิมทุกบรรทัด)
-- ---------------------------------------------------------------------
create or replace function public.settle_game_delivery(
  p_item uuid, p_token uuid, p_status text, p_reference text, p_note text, p_retry_seconds integer default 10,
  p_secret_enc text default null
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype; v_job public.game_delivery_jobs%rowtype; v_item public.order_items%rowtype;
  v_refund bigint := 0; v_kind text; v_label text;
begin
  if p_status is null or p_status not in ('processing', 'succeeded', 'review', 'refunded') then
    raise exception 'invalid_game_delivery_status';
  end if;
  select o.* into v_order from public.orders o join public.order_items i on i.order_id = o.id where i.id = p_item for update of o;
  if not found or v_order.status not in ('paid', 'processing') then return false; end if;
  select * into v_job from public.game_delivery_jobs where order_item_id = p_item for update;
  if not found or v_job.status in ('succeeded', 'refunded') then return false; end if;
  if p_token is not null and v_job.claim_token is distinct from p_token then return false; end if;
  select * into v_item from public.order_items where id = p_item;
  select p.kind::text into v_kind from public.product_variants v join public.products p on p.id = v.product_id
   where v.id = v_item.variant_id;
  v_label := case v_kind when 'mobile' then 'เติมเงินมือถือ' when 'card' then 'ซื้อบัตร' when 'bill' then 'จ่ายบิล' else 'เติมเกม' end;

  if p_status = 'refunded' then
    v_refund := case when v_order.subtotal_satang > 0
      then round(v_item.unit_price_satang * v_item.quantity * v_order.amount_satang::numeric / v_order.subtotal_satang)::bigint
      else 0 end;
    if v_order.user_id is not null and v_refund > 0 and v_order.payment_method = 'wallet' then
      perform public.wallet_apply(v_order.user_id, v_refund, 'refund', v_order.id, 'คืนเงิน' || v_label || 'ไม่สำเร็จ ' || v_order.order_no, null);
    else
      v_refund := 0;
    end if;
  end if;

  update public.game_delivery_jobs
     set status = p_status,
         provider_reference = coalesce(p_reference, provider_reference),
         provider_note = coalesce(p_note, provider_note),
         review_reason = case when p_status in ('review', 'refunded') then p_note else null end,
         refunded_satang = case when p_status = 'refunded' then v_refund else refunded_satang end,
         claim_token = null,
         available_at = now() + make_interval(secs => greatest(coalesce(p_retry_seconds, 10), 1)),
         settled_at = case when p_status in ('succeeded', 'refunded') then now() else null end,
         updated_at = now()
   where order_item_id = p_item;

  if p_status = 'succeeded' then
    if p_secret_enc is not null then
      insert into public.inventory (variant_id, secret_ciphertext, status, delivered_order_item_id, delivered_at, batch_label)
      values (v_item.variant_id, p_secret_enc, 'delivered', p_item, now(), 'wepay');
    end if;
    update public.order_items set delivered_at = now(), delivery_note = null where id = p_item and delivered_at is null;
  elsif p_status = 'refunded' then
    update public.order_items set delivery_note = v_label || 'ไม่สำเร็จ คืนเงินเข้ากระเป๋าแล้ว' where id = p_item;
  end if;

  if p_status in ('succeeded', 'refunded') then
    if not exists (
      select from public.order_items i
       where i.order_id = v_order.id and i.delivered_at is null
         and not exists (select from public.game_delivery_jobs j where j.order_item_id = i.id and j.status = 'refunded')
    ) then
      if exists (select from public.order_items where order_id = v_order.id and delivered_at is not null) then
        update public.orders set status = 'delivered', delivered_at = now() where id = v_order.id;
      else
        update public.orders set status = 'refunded' where id = v_order.id;
        update public.payments set status = 'refunded' where order_id = v_order.id and status = 'successful';
      end if;
    end if;
    if v_order.user_id is not null then
      insert into public.notifications(user_id, type, title, body, link)
      values (v_order.user_id, 'order',
              case when p_status = 'succeeded' then v_label || 'สำเร็จ' else v_label || 'ไม่สำเร็จ' end,
              case when p_status = 'succeeded'
                   then case when p_secret_enc is not null then 'ดูรหัสบัตรได้ที่ประวัติคำสั่งซื้อ' else 'ดูสถานะได้ที่ประวัติคำสั่งซื้อ' end
                   else 'คืนเงิน ' || to_char(v_refund / 100.0, 'FM999,999,990.00') || ' บาท เข้ากระเป๋าแล้ว' end,
              '/account/orders/' || v_order.id);
    end if;
  end if;
  return true;
end;
$$;

create or replace function public.game_review_alert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_no text; v_kind text; v_label text; v_test boolean;
begin
  if new.status <> 'review' or (tg_op = 'UPDATE' and old.status = 'review') then
    return null;
  end if;
  select o.order_no, o.is_test, p.kind::text into v_no, v_test, v_kind
    from public.order_items i
    join public.orders o on o.id = i.order_id
    left join public.product_variants v on v.id = i.variant_id
    left join public.products p on p.id = v.product_id
   where i.id = new.order_item_id;
  v_label := case v_kind when 'mobile' then 'เติมเงินมือถือ' when 'card' then 'ซื้อบัตร' when 'bill' then 'จ่ายบิล' else 'เติมเกม' end;

  insert into public.notifications (user_id, type, title, body, link)
  select distinct ur.user_id, 'game_review',
         v_label || 'รอตรวจ: ' || coalesce(v_no, ''),
         left(coalesce(new.review_reason, 'ระบบยืนยันผลไม่ได้'), 200) || ' · กดลองใหม่/ยืนยัน/คืนเงินที่คิวเติมเกม',
         '/admin/game-delivery'
    from public.user_roles ur
    join public.role_permissions rp on rp.role_code = ur.role_code
   where rp.permission_code = 'orders.manage';

  -- คำสั่งซื้อทดสอบไม่ต้องรบกวน Telegram
  if not coalesce(v_test, false) then
    perform public.queue_telegram('game_review',
      '🎮 ' || v_label || 'รอตรวจ ' || coalesce(v_no, '') || ' · ' || left(coalesce(new.review_reason, 'ระบบยืนยันผลไม่ได้'), 200));
  end if;
  return null;
end;
$$;
