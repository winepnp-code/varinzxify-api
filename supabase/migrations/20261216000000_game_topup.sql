-- =====================================================================
-- เติมเกมผ่านผู้ให้บริการจริง (wePAY) — อ่านภาพรวมที่ src/modules/game-topup/README.md
--
-- ใช้ระบบสินค้า/ตะกร้า/ชำระเงินเดิม (กติกา CLAUDE.md ข้อ 3):
--   เกม 1 เกม = สินค้า kind 'game' · แพ็กเกจ = variant โหมด provider
--   provider_sku รูปแบบ  wepay.gtopup.<รหัสเกม>.<ราคาทุนบาท>  เช่น wepay.gtopup.ROV-M.90
-- ขั้นตอน: จ่ายเงิน → คิว game_delivery_jobs → ส่งให้ wePAY (dest_ref) → wePAY แจ้งผลกลับ
--          (webhook /api/webhooks/wepay) หรือระบบถามผลเอง → สำเร็จ = ส่งมอบ / ล้มเหลว = คืนเงินเข้ากระเป๋า
-- =====================================================================

-- ข้อมูลเกมที่นำเข้าจาก wePAY (รายชื่อเซิร์ฟเวอร์ + รูปแบบ UID) ใช้ตรวจ UID ก่อนรับคำสั่งซื้อ
create table public.game_topup_games (
  company_id text primary key,
  provider text not null default 'wepay',
  product_id uuid references public.products(id) on delete set null,
  name text not null,
  servers jsonb not null default '[]'::jsonb,   -- [{ value, name }] ว่าง = ไม่มีรายชื่อให้เลือก
  uid_pattern text,                               -- regex จาก wePAY (refs_format.ref1) ตรวจ "UID[ เซิร์ฟเวอร์]"
  updated_at timestamptz not null default now()
);
alter table public.game_topup_games enable row level security;
grant select, insert, update, delete on public.game_topup_games to service_role;

-- คิวส่งของเกม: เพิ่มเลขอ้างอิงที่ส่งให้ผู้ให้บริการ (dest_ref ตัวอักษร/ตัวเลข ≤ 20 ตัว คงที่ต่อรายการ
-- ส่งซ้ำได้ปลอดภัย เพราะ wePAY ปฏิเสธ dest_ref ซ้ำด้วยรหัส 30016 → ไม่ตัดเงินซ้ำ)
alter table public.game_delivery_jobs
  add column dest_ref text generated always as ('VZ' || upper(substr(replace(order_item_id::text, '-', ''), 1, 18))) stored,
  add column provider_note text,          -- ข้อความ/SMS จากผู้ให้บริการ (ไว้ตรวจย้อนหลัง)
  add column refunded_satang bigint,      -- ยอดที่คืนเข้ากระเป๋าเมื่อเติมไม่สำเร็จ
  add column settled_at timestamptz;
create unique index game_delivery_jobs_dest_ref on public.game_delivery_jobs(dest_ref);
alter table public.game_delivery_jobs drop constraint game_delivery_jobs_status_check;
alter table public.game_delivery_jobs add constraint game_delivery_jobs_status_check
  check (status in ('queued', 'processing', 'succeeded', 'review', 'refunded'));

-- บันทึกทุกครั้งที่ผู้ให้บริการเรียก webhook (ตรวจย้อนหลัง/แก้ปัญหา) — เก็บเฉพาะฝั่งเซิร์ฟเวอร์
create table public.provider_callbacks (
  id bigserial primary key,
  provider text not null,
  dest_ref text,
  payload jsonb not null,
  result text,
  created_at timestamptz not null default now()
);
alter table public.provider_callbacks enable row level security;
grant select, insert on public.provider_callbacks to service_role;
grant usage on sequence public.provider_callbacks_id_seq to service_role;

-- ค่าตั้ง (ไม่แสดงหน้าร้าน) แก้ที่หลังบ้าน /admin/game-topup และ /admin/settings/game_topup
insert into public.store_settings (key, value, is_public) values
  ('game_topup', '{
    "enabled": false,
    "markup_percent": 5,
    "review_after_minutes": 30
  }'::jsonb, false)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------
-- place_order: รับแพ็กเกจเติมเกมจริงเมื่อ API ยืนยันว่าเปิดขาย (provider_live)
-- (ของเดิมรับเฉพาะ provider_test = คำสั่งซื้อทดสอบ) ส่วนอื่นเหมือนเดิมทุกบรรทัด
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
  select v_order, v.id, coalesce((it ->> 'quantity')::integer, 1), public.clearance_price(v.id), coalesce(v.cost_price_satang, 0),
         nullif(trim(it ->> 'player_uid'), ''), (it ->> 'renewal_of')::uuid, nullif(trim(it ->> 'player_server'), ''), v.delivery_mode, v.provider_sku,
         v.delivery_template is not null or v.delivery_mode = 'provider'
    from jsonb_array_elements(p_items) it
    join public.product_variants v on v.id = (it ->> 'variant_id')::uuid;

  perform public.reserve_order_stock(v_order, p_hold_minutes);
  return v_order;
end;
$$;

-- ---------------------------------------------------------------------
-- หยิบงานถัดไปจากคิว: p_live = true เมื่อเปิดขายจริงและตั้งค่าผู้ให้บริการครบ
-- (ปิดอยู่ = หยิบเฉพาะคำสั่งซื้อทดสอบ เหมือนเดิม) — คืน dest_ref และยอดทุนไปด้วย
-- ---------------------------------------------------------------------
drop function public.claim_game_delivery();
create function public.claim_game_delivery(p_live boolean default false)
returns table(item_id uuid, token uuid, attempt integer, reference text, sku text, uid text, server text,
              dest_ref text, is_test boolean, queued_at timestamptz)
language sql security definer set search_path = '' as $$
  with next_job as (
    select j.order_item_id from public.game_delivery_jobs j
    join public.order_items i on i.id = j.order_item_id
    join public.orders o on o.id = i.order_id
    where j.status in ('queued', 'processing') and j.available_at <= now()
      and (o.is_test or p_live) and o.status in ('paid', 'processing')
      and i.delivered_at is null
    order by j.available_at limit 1 for update of j skip locked
  ), claimed as (
    update public.game_delivery_jobs j
       set status = 'processing', attempts = j.attempts + 1, claim_token = gen_random_uuid(),
           available_at = now() + interval '60 seconds', updated_at = now()
      from next_job n where j.order_item_id = n.order_item_id
    returning j.*
  )
  select c.order_item_id, c.claim_token, c.attempts, c.provider_reference, i.provider_sku, i.player_uid, i.player_server,
         c.dest_ref, o.is_test, o.paid_at
  from claimed c join public.order_items i on i.id = c.order_item_id join public.orders o on o.id = i.order_id;
$$;

-- ---------------------------------------------------------------------
-- บันทึกผลเติมเกม (ใช้ทั้งงานคิว [มี token] และ webhook/แอดมิน [token = null])
--   processing = รอผล (ถามใหม่อีก p_retry_seconds วินาที)
--   succeeded  = ส่งมอบแล้ว            review = รอทีมงานตรวจ
--   refunded   = เติมไม่สำเร็จแน่นอน → คืนเงินส่วนของรายการนี้เข้ากระเป๋าในธุรกรรมเดียว
-- ทำซ้ำได้: งานที่จบแล้ว (succeeded/refunded) จะไม่ถูกเปลี่ยนอีก → ไม่คืนเงินซ้ำ
-- ---------------------------------------------------------------------
create function public.settle_game_delivery(
  p_item uuid, p_token uuid, p_status text, p_reference text, p_note text, p_retry_seconds integer default 10
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype; v_job public.game_delivery_jobs%rowtype; v_item public.order_items%rowtype;
  v_refund bigint := 0;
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

  if p_status = 'refunded' then
    -- ส่วนแบ่งยอดที่ลูกค้าจ่ายจริง (หลังส่วนลด) ของรายการนี้
    v_refund := case when v_order.subtotal_satang > 0
      then round(v_item.unit_price_satang * v_item.quantity * v_order.amount_satang::numeric / v_order.subtotal_satang)::bigint
      else 0 end;
    if v_order.user_id is not null and v_refund > 0 and v_order.payment_method = 'wallet' then
      perform public.wallet_apply(v_order.user_id, v_refund, 'refund', v_order.id, 'คืนเงินเติมเกมไม่สำเร็จ ' || v_order.order_no, null);
    else
      v_refund := 0; -- ช่องทางอื่นให้ทีมงานคืนเองจากหน้าการชำระเงิน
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
    update public.order_items set delivered_at = now(), delivery_note = null where id = p_item and delivered_at is null;
  elsif p_status = 'refunded' then
    update public.order_items set delivery_note = 'เติมเกมไม่สำเร็จ คืนเงินเข้ากระเป๋าแล้ว' where id = p_item;
  end if;

  if p_status in ('succeeded', 'refunded') then
    -- ปิดคำสั่งซื้อเมื่อทุกรายการจบ (ส่งแล้ว หรือคืนเงินแล้ว)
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
              case when p_status = 'succeeded' then 'เติมเกมสำเร็จ' else 'เติมเกมไม่สำเร็จ' end,
              case when p_status = 'succeeded' then 'ดูสถานะได้ที่ประวัติคำสั่งซื้อ'
                   else 'คืนเงิน ' || to_char(v_refund / 100.0, 'FM999,999,990.00') || ' บาท เข้ากระเป๋าแล้ว' end,
              '/account/orders/' || v_order.id);
    end if;
  end if;
  return true;
end;
$$;

revoke execute on function public.claim_game_delivery(boolean), public.settle_game_delivery(uuid, uuid, text, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.claim_game_delivery(boolean), public.settle_game_delivery(uuid, uuid, text, text, text, integer)
  to service_role;
