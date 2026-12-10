-- =====================================================================
-- แอปพรีเมียม ระยะ 3 — ขยายระบบ (ตามแผนเจ้าของ · src/modules/premium/README.md)
--   1) ราคาตัวแทน + โควตาตัวแทน: บทบาทใหม่ reseller · ราคา/โควตาต่อแพ็กเกจ (จำกัดจำนวนที่ซื้อได้ต่อวันหรือต่อเดือน)
--   2) ต่ออายุจอเดิม: ต่อได้เมื่อชุด (บัญชี) ยังใช้ได้ถึงวันใหม่ ไม่งั้นหน้าเว็บเสนอ "ซื้อซ้ำ" แทน
--   3) แจ้งหมดอายุ: แจ้งลูกค้าก่อนสิทธิ์หมด (ในเว็บ + อีเมลผ่านคิว)
--   4) Telegram: แจ้งร้านผ่านคิว outbox (token อยู่ใน env ฝั่ง API เท่านั้น)
--   5) ตัวเชื่อมผู้ให้บริการ (HTTP): ขายแล้วระบบขอโค้ด/ลิงก์จากผู้ให้บริการผ่านคิว แล้วเก็บแบบเข้ารหัส
--   6) จ่ายตรง QR/บัตร: สร้างออเดอร์รอจ่าย (ไม่จองสต๊อก) → ตัดสต๊อกหลังเงินเข้าจริงใน mark_order_paid
--      ของไม่พอหลังเงินเข้า = รายการ "จ่ายแล้วแต่ของไม่พอ" ในงานค้าง (ส่งเมื่อเติมของ หรือคืนเป็นยอดเงิน)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0) คอลัมน์/ค่าที่ใช้ร่วมกัน
-- ---------------------------------------------------------------------
alter table public.inventory_events drop constraint inventory_events_kind_check;
alter table public.inventory_events add constraint inventory_events_kind_check
  check (kind in ('created', 'sold', 'paused', 'resumed', 'edited', 'expired', 'review', 'replaced', 'notified',
                  'reviewed', 'voided', 'expiry_set', 'rejected', 'renewed', 'allocated', 'refunded'));

-- ส่งแจ้งเตือนหมดอายุแล้ว (ต่ออายุ = ล้าง เพื่อแจ้งรอบใหม่ได้)
alter table public.inventory add column expiry_reminded_at timestamptz;
-- รายการต่ออายุ: ต่อจอไหน
alter table public.order_items add column renews_unit_id uuid references public.inventory (id) on delete set null;

-- คิว outbox ใช้กับงานชนิดใหม่ + ข้อมูลประกอบ (ข้อความ Telegram) — ไม่มีค่าความลับ
alter table public.outbox add column payload jsonb;
alter table public.outbox drop constraint outbox_kind_check;
alter table public.outbox add constraint outbox_kind_check
  check (kind in ('order_paid', 'telegram', 'provider_allocate', 'unit_expiring'));

-- ---------------------------------------------------------------------
-- 1) ตัวแทน: บทบาท + ราคา + โควตา
-- ---------------------------------------------------------------------
alter table public.roles drop constraint if exists roles_code_check;
alter table public.roles add constraint roles_code_check
  check (code in ('super_admin', 'admin', 'staff', 'customer', 'reseller'));
insert into public.roles (code, name, rank) values ('reseller', 'ตัวแทน', 5) on conflict (code) do nothing;

-- ราคาตัวแทน (ว่าง = ใช้ราคาปลีก) · โควตา = จำนวนที่ซื้อได้ต่อรอบ (ว่าง = ไม่จำกัด)
alter table public.product_variants
  add column reseller_price_satang bigint check (reseller_price_satang is null or reseller_price_satang >= 0),
  add column reseller_quota integer check (reseller_quota is null or reseller_quota between 1 and 100000),
  add column reseller_quota_period text not null default 'day' check (reseller_quota_period in ('day', 'month'));

create function public.is_reseller(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.user_roles where user_id = p_user and role_code = 'reseller');
$$;

-- ราคาต่อชิ้นของผู้ซื้อคนนี้: ตัวแทน + มีราคาตัวแทน = ราคาตัวแทน (ไม่ลด VIP ซ้ำ) · ที่เหลือ = ราคาปลีก + ส่วนลด VIP เดิม
create function public.premium_price_for(p_user uuid, p_variant uuid)
returns table (unit_price bigint, tier text, vip_percent integer)
language sql stable security definer set search_path = '' as $$
  select case when x.reseller then v.reseller_price_satang else public.clearance_price(p_variant) end,
         case when x.reseller then 'reseller' else 'retail' end,
         case when x.reseller then 0 else public.current_vip_discount(p_user) end
    from public.product_variants v
    cross join lateral (select public.is_reseller(p_user) and v.reseller_price_satang is not null as reseller) x
   where v.id = p_variant;
$$;

-- โควตาที่เหลือของตัวแทนในรอบนี้ (null = ไม่จำกัด) · รอบนับตามเวลาไทย (UTC+7 ไม่มีเวลาออมแสง)
-- นับออเดอร์ที่จ่ายแล้ว + ออเดอร์รอจ่ายที่ยังไม่หมดเวลา (จ่ายตรง QR) · ไม่นับการต่ออายุ
create function public.premium_quota_left(p_user uuid, p_variant uuid) returns integer
language plpgsql stable security definer set search_path = '' as $$
declare v record; v_from timestamptz; v_used integer;
begin
  select reseller_quota, reseller_quota_period into v from public.product_variants where id = p_variant;
  if v.reseller_quota is null or not public.is_reseller(p_user) then return null; end if;
  v_from := date_trunc(case when v.reseller_quota_period = 'month' then 'month' else 'day' end, now() + interval '7 hours')
            - interval '7 hours';
  select coalesce(sum(i.quantity), 0) into v_used
    from public.order_items i join public.orders o on o.id = i.order_id
   where o.user_id = p_user and i.variant_id = p_variant and i.renewal_of is null and o.created_at >= v_from
     and (o.status in ('paid', 'processing', 'delivered') or (o.status = 'pending' and o.reserved_until > now()));
  return greatest(v.reseller_quota - v_used, 0);
end;
$$;

-- ---------------------------------------------------------------------
-- 5) ตัวเชื่อมผู้ให้บริการ (ตารางต้องมีก่อนผูกกับแพ็กเกจ)
-- ---------------------------------------------------------------------
create table public.provider_connectors (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  endpoint_url text not null check (endpoint_url ~ '^https?://'),
  secret_ciphertext text,                      -- คีย์ลับสำหรับเซ็นคำขอ (เข้ารหัส INVENTORY_ENCRYPTION_KEY)
  test_mode boolean not null default true,     -- ทดลอง: ไม่เรียกจริง สร้างโค้ดตัวอย่างให้
  active boolean not null default true,
  last_ok_at timestamptz,
  last_error text,
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.provider_connectors enable row level security;
grant select, insert, update, delete on public.provider_connectors to service_role;
alter table public.product_variants
  add column provider_connector_id uuid references public.provider_connectors (id) on delete set null;

-- ---------------------------------------------------------------------
-- 4) Telegram: ใส่คิวเมื่อเปิดใช้และเปิดเหตุการณ์นั้นไว้ (ค่าตั้ง telegram ไม่เปิดเผยหน้าร้าน)
-- ---------------------------------------------------------------------
create function public.queue_telegram(p_event text, p_text text) returns void
language plpgsql security definer set search_path = '' as $$
declare s jsonb;
begin
  select value into s from public.store_settings where key = 'telegram';
  if s is null or not coalesce((s ->> 'enabled')::boolean, false)
     or not coalesce((s ->> ('on_' || p_event))::boolean, false) then
    return;
  end if;
  insert into public.outbox (kind, ref_id, payload)
  values ('telegram', gen_random_uuid(), jsonb_build_object('event', p_event, 'text', left(p_text, 3500)));
end;
$$;

-- จำนวนเงินแบบไทย 1,234.00
create function public.baht(p_satang bigint) returns text
language sql immutable set search_path = '' as $$
  select to_char(coalesce(p_satang, 0) / 100.0, 'FM999,999,999,990.00');
$$;

-- แจ้งเตือนใกล้หมด (เดิม) + ส่ง Telegram
create or replace function public.inventory_low_stock_alert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v record; v_left integer;
begin
  select pv.id, pv.name, pv.low_stock_threshold, pv.low_stock_alerted_at, pv.form_template_id, pv.active, p.name as product_name
    into v
    from public.product_variants pv join public.products p on p.id = pv.product_id
   where pv.id = new.variant_id;
  if not found or not v.active then return null; end if;
  select count(*) into v_left from public.inventory where variant_id = new.variant_id and status = 'available';

  if tg_op = 'UPDATE' and old.status = 'available' and new.status is distinct from 'available'
     and v_left <= v.low_stock_threshold and v.low_stock_alerted_at is null then
    update public.product_variants set low_stock_alerted_at = now() where id = v.id;
    insert into public.notifications (user_id, type, title, body, link)
    select distinct ur.user_id, 'stock',
           case when v_left = 0 then 'สต๊อกหมด: ' else 'สต๊อกใกล้หมด: ' end || v.product_name || ' · ' || v.name,
           'เหลือ ' || v_left || ' (แจ้งเมื่อเหลือ ≤ ' || v.low_stock_threshold || ')',
           case when v.form_template_id is not null
                then '/admin/premium?tab=stock&variant=' || v.id else '/admin/inventory' end
      from public.user_roles ur
      join public.role_permissions rp on rp.role_code = ur.role_code
     where rp.permission_code = 'inventory.manage';
    perform public.queue_telegram('low_stock',
      case when v_left = 0 then '🔴 สต๊อกหมด: ' else '🟠 สต๊อกใกล้หมด: ' end || v.product_name || ' · ' || v.name
      || ' (เหลือ ' || v_left || ')');
  elsif v_left > v.low_stock_threshold and v.low_stock_alerted_at is not null then
    update public.product_variants set low_stock_alerted_at = null where id = v.id;
  end if;
  return null;
end;
$$;

-- เคลมใหม่ → Telegram (ไม่ส่งข้อความที่ลูกค้าพิมพ์ เพราะอาจมีรหัสผ่าน)
create function public.premium_claim_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_no text; v_name text; v_slot smallint;
begin
  select order_no into v_no from public.orders where id = new.order_id;
  select snapshot ->> 'product_name' || ' · ' || (snapshot ->> 'variant_name') into v_name
    from public.order_items where id = new.order_item_id;
  select slot into v_slot from public.inventory where id = new.unit_id;
  perform public.queue_telegram('claim',
    '🛠 เคลมใหม่ ' || coalesce(v_no, '') || ' · ' || coalesce(v_name, '') || ' · จอ ' || coalesce(v_slot::text, '–'));
  return null;
end;
$$;
create trigger premium_claims_telegram after insert on public.premium_claims
  for each row execute function public.premium_claim_telegram();

-- จบงานคิว (เดิม) + แจ้ง Telegram เมื่องานส่งไม่สำเร็จครบ 5 ครั้ง (ยกเว้นงาน Telegram เอง กันวนซ้ำ)
create or replace function public.outbox_finish(p_id bigint, p_error text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare r record; v_no text;
begin
  update public.outbox
     set status = case when p_error is null then 'done' when attempts >= 5 then 'failed' else 'pending' end,
         done_at = case when p_error is null then now() end,
         last_error = left(p_error, 500),
         next_at = case when p_error is null then next_at else now() + make_interval(mins => power(2, attempts)::integer) end
   where id = p_id and status = 'processing'
  returning status, kind, ref_id into r;
  if r.status = 'failed' and r.kind <> 'telegram' then
    select o.order_no into v_no from public.orders o where o.id = r.ref_id
    union all
    select o.order_no from public.order_items i join public.orders o on o.id = i.order_id where i.id = r.ref_id
    limit 1;
    perform public.queue_telegram('delivery_failed',
      '⚠️ ส่งไม่สำเร็จ (' || case r.kind when 'order_paid' then 'แจ้งเตือนออเดอร์'
                                         when 'provider_allocate' then 'ขอสิทธิ์จากผู้ให้บริการ'
                                         when 'unit_expiring' then 'อีเมลแจ้งหมดอายุ' else r.kind end
      || ') ' || coalesce(v_no, '') || ' — ดูที่ งานค้าง');
  end if;
end;
$$;

-- คิวแจ้งเตือนออเดอร์ (เดิม): เฉพาะออเดอร์จ่ายด้วยยอดเงิน (ซื้อทันที/ต่ออายุ)
-- ออเดอร์จ่ายตรง QR/บัตรยังไม่จ่ายตอนสร้าง → webhook เรียก afterOrderPaid เองเมื่อเงินเข้า
create or replace function public.premium_queue_order() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (select payment_method from public.orders where id = new.order_id) = 'wallet' then
    insert into public.outbox (kind, ref_id) values ('order_paid', new.order_id) on conflict do nothing;
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- 6) หยิบหน่วยตามกติกาเดิมของ buy_now (ใช้ตอนเงินเข้าแบบจ่ายตรง / เติมของให้รายการที่รอ)
--    ไม่ส่งบางส่วน: ของไม่ครบ = ไม่หยิบเลย คืน 0
-- ---------------------------------------------------------------------
create function public.premium_allocate(p_item uuid, p_need integer) returns integer
language plpgsql security definer set search_path = '' as $$
declare it record; v record; v_until timestamptz; v_ids uuid[] := '{}'; v_got uuid[]; v_set record; v_need integer;
begin
  if p_need is null or p_need <= 0 then return 0; end if;
  select i.id, i.order_id, i.variant_id into it from public.order_items i where i.id = p_item;
  select * into v from public.product_variants where id = it.variant_id;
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
-- ยืนยันเงินเข้า (แทนฉบับ 20261211000000_worklist.sql) — เพิ่มเฉพาะส่วนแอปพรีเมียม ที่เหลือเหมือนเดิม
--   ต่ออายุจอ → ขยายวันหมดอายุของจอนั้น
--   แพ็กเกจผูกผู้ให้บริการ → รอส่ง (provider_pending) + ใส่คิวขอสิทธิ์
--   แพ็กเกจพรีเมียม → ส่งหน่วยที่ buy_now ผูกไว้ หรือหยิบตามกติกา (จ่ายตรง) · ไม่พอ = paid_no_stock
--   แพ็กเกจพรีเมียมไม่สร้าง subscriptions (ต่ออายุรายจอแทน)
-- ---------------------------------------------------------------------
create or replace function public.mark_order_paid(p_order uuid, p_payment uuid, p_amount bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype; v_item record; v_mult numeric; v_rules jsonb; v_all_auto boolean := true; v_days integer;
  v_got integer; v_more integer; v_premium boolean := false; v_names text := '';
begin
  select * into v_order from public.orders where id = p_order for update;
  if not found then raise exception 'order_not_found'; end if;
  if v_order.status <> 'pending' then return false; end if;
  if v_order.amount_satang <> p_amount then raise exception 'amount_mismatch'; end if;

  update public.payments set status = 'successful' where id = p_payment and order_id = p_order;
  update public.orders set status = 'paid', paid_at = now(), reserved_until = null where id = p_order;

  for v_item in
    select i.id, i.quantity, i.renewal_of, i.renews_unit_id, i.snapshot, (i.snapshot is not null) as premium,
           v.id as variant_id, v.delivery_mode, v.duration_days, v.product_id, v.sale_type, v.provider_connector_id
      from public.order_items i join public.product_variants v on v.id = i.variant_id
     where i.order_id = p_order
  loop
    if v_item.premium then
      v_premium := true;
      v_names := v_names || case when v_names = '' then '' else ', ' end
                 || coalesce(v_item.snapshot ->> 'product_name', '') || ' · ' || coalesce(v_item.snapshot ->> 'variant_name', '')
                 || ' ×' || v_item.quantity;
    end if;

    if v_item.renews_unit_id is not null then
      -- ต่ออายุจอเดิม: วันใหม่คำนวณตอนสั่ง (snapshot.renew_until)
      update public.inventory
         set account_expires_at = (v_item.snapshot ->> 'renew_until')::timestamptz, expiry_reminded_at = null
       where id = v_item.renews_unit_id;
      insert into public.inventory_events (inventory_id, set_id, order_id, kind, note)
      select u.id, u.set_id, p_order, 'renewed', 'ต่ออายุถึง ' || (v_item.snapshot ->> 'renew_until')
        from public.inventory u where u.id = v_item.renews_unit_id;
      update public.order_items set delivered_at = now() where id = v_item.id;
    elsif v_item.renewal_of is not null then
      update public.order_items set delivered_at = now() where id = v_item.id;
    elsif v_item.sale_type = 'made_to_order' then
      v_all_auto := false;
      update public.order_items set delivery_note = 'made_to_order' where id = v_item.id;
    elsif v_item.premium and v_item.provider_connector_id is not null then
      -- ผู้ให้บริการออกโค้ด/ลิงก์ให้ (ตัวทำงานคิว provider_allocate → premium.provider.ts)
      v_all_auto := false;
      update public.order_items set delivery_note = 'provider_pending' where id = v_item.id;
      insert into public.outbox (kind, ref_id) values ('provider_allocate', v_item.id) on conflict do nothing;
    elsif v_item.premium and v_item.delivery_mode = 'inventory' then
      update public.inventory
         set status = 'delivered', delivered_order_item_id = v_item.id, delivered_at = now(), reserved_until = null
       where reserved_order_id = p_order and variant_id = v_item.variant_id and status = 'reserved';
      get diagnostics v_got = row_count;
      if v_got < v_item.quantity then
        v_got := v_got + public.premium_allocate(v_item.id, v_item.quantity - v_got);
      end if;
      if v_got < v_item.quantity then
        -- เงินเข้าแล้วแต่ของไม่พอ (จ่ายตรง QR/บัตร): ไม่ส่งบางส่วน รอเติมของหรือคืนเป็นยอดเงิน (งานค้าง)
        v_all_auto := false;
        update public.order_items set delivery_note = 'paid_no_stock' where id = v_item.id;
        perform public.queue_telegram('paid_no_stock',
          '💸 เงินเข้าแต่ของไม่พอ ' || v_order.order_no || ' · ' || coalesce(v_item.snapshot ->> 'product_name', '')
          || ' ×' || v_item.quantity || ' — ดูที่ งานค้าง');
      else
        update public.order_items set delivered_at = now() where id = v_item.id;
      end if;
    elsif v_item.delivery_mode = 'inventory' then
      update public.inventory
         set status = 'delivered', delivered_order_item_id = v_item.id, delivered_at = now(), reserved_until = null
       where reserved_order_id = p_order and variant_id = v_item.variant_id and status = 'reserved';
      get diagnostics v_got = row_count;
      v_more := 0;
      if v_got < v_item.quantity then
        with picked as (
          select id from public.inventory
           where variant_id = v_item.variant_id and status = 'available'
           order by created_at limit (v_item.quantity - v_got) for update skip locked
        )
        update public.inventory inv
           set status = 'delivered', reserved_order_id = p_order, delivered_order_item_id = v_item.id, delivered_at = now()
          from picked where inv.id = picked.id;
        get diagnostics v_more = row_count;
      end if;
      if v_got + v_more < v_item.quantity then
        v_all_auto := false;
        update public.order_items
           set delivery_note = case when v_item.sale_type = 'preorder' then 'preorder' else 'awaiting_stock' end
         where id = v_item.id;
      else
        update public.order_items set delivered_at = now() where id = v_item.id;
      end if;
    else
      v_all_auto := false;
      if v_item.sale_type = 'preorder' then
        update public.order_items set delivery_note = 'preorder' where id = v_item.id;
      end if;
    end if;

    if v_item.duration_days is not null and v_order.user_id is not null and not v_item.premium then
      if v_item.renewal_of is not null then
        update public.subscriptions
           set expires_at = greatest(expires_at, now()) + make_interval(days => v_item.duration_days * v_item.quantity),
               status = 'active', reminder_sent_at = null
         where order_item_id = v_item.renewal_of and user_id = v_order.user_id;
      else
        insert into public.subscriptions (user_id, order_item_id, variant_id, expires_at)
        values (v_order.user_id, v_item.id, v_item.variant_id, now() + make_interval(days => v_item.duration_days * v_item.quantity));
      end if;
    end if;

    update public.products set sold_count = sold_count + v_item.quantity
     where id = v_item.product_id and v_item.renews_unit_id is null;
  end loop;

  if v_order.coupon_id is not null then
    insert into public.coupon_usages (coupon_id, user_id, order_id, discount_satang)
    values (v_order.coupon_id, v_order.user_id, p_order, v_order.discount_satang);
    update public.coupons set used_count = used_count + 1 where id = v_order.coupon_id;
  end if;

  if v_order.kind = 'membership' then
    select duration_days into v_days from public.membership_plans where id = v_order.membership_plan_id;
    insert into public.user_memberships (user_id, plan_id, order_id, starts_at, expires_at)
    select v_order.user_id, v_order.membership_plan_id, p_order, now(),
           greatest(now(), coalesce((select max(expires_at) from public.user_memberships where user_id = v_order.user_id), now()))
             + make_interval(days => coalesce(v_days, 36500));
  end if;

  if v_order.user_id is not null then
    select value into v_rules from public.store_settings where key = 'star_rules';
    select coalesce(max(mp.star_multiplier), 1) into v_mult
      from public.user_memberships um join public.membership_plans mp on mp.id = um.plan_id
     where um.user_id = v_order.user_id and (um.expires_at is null or um.expires_at > now());
    perform public.stars_apply(
      v_order.user_id,
      floor(v_order.amount_satang::numeric / coalesce((v_rules ->> 'satang_per_star')::numeric, 1000) * v_mult)::integer,
      'order', p_order,
      now() + make_interval(days => coalesce((v_rules ->> 'expire_days')::integer, 365))
    );
  end if;

  if v_order.user_id is not null then
    with r as (
      update public.referrals set first_order_id = p_order, rewarded_at = now()
       where referee_id = v_order.user_id and rewarded_at is null
      returning id, referrer_id
    )
    select public.stars_apply(r.referrer_id, coalesce((v_rules ->> 'referral_stars')::integer, 0), 'referral', r.id) into v_days from r
     where coalesce((v_rules ->> 'referral_stars')::integer, 0) > 0;
  end if;

  if v_all_auto then
    update public.orders set status = 'delivered', delivered_at = now() where id = p_order;
  else
    update public.orders set status = 'processing' where id = p_order;
  end if;

  if v_premium then
    perform public.queue_telegram('order_paid',
      '🛒 ขายแล้ว ' || v_order.order_no || ' · ' || v_names || ' · ฿' || public.baht(v_order.amount_satang));
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- ซื้อทันทีด้วยยอดเงิน (แทนฉบับ 20261220000100_premium_stock.sql)
--   เพิ่ม: ราคาตัวแทน · โควตาตัวแทน · แพ็กเกจผูกผู้ให้บริการ (ไม่ใช้สต๊อก รอผู้ให้บริการออกให้)
-- ---------------------------------------------------------------------
create or replace function public.buy_now(
  p_user uuid, p_email text, p_variant uuid, p_quantity integer, p_idempotency_key text,
  p_buyer_inputs jsonb default null, p_snapshot jsonb default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_var record; v_unit bigint; v_subtotal bigint; v_discount bigint := 0; v_payment uuid;
  v_ids uuid[] := '{}'; v_got uuid[]; v_set record; v_need integer; v_left integer; v_until timestamptz; v_item uuid;
  v_price record; v_quota integer;
begin
  if p_user is null then raise exception 'login_required'; end if;
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then raise exception 'idempotency_required'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 10 then raise exception 'quantity_invalid'; end if;

  select v.*, p.status as product_status, p.name as product_name into v_var
    from public.product_variants v join public.products p on p.id = v.product_id
   where v.id = p_variant for no key update of v;
  if not found or not v_var.active or v_var.product_status <> 'active' then raise exception 'variant_unavailable'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;
  if v_var.form_template_id is null or v_var.delivery_mode <> 'inventory' or v_var.sale_type <> 'instant' then
    raise exception 'not_instant';
  end if;

  -- โควตาตัวแทน (ล็อกแถวแพ็กเกจแล้ว → คำขอพร้อมกันของคนเดียวกันนับถูกต้อง)
  v_quota := public.premium_quota_left(p_user, p_variant);
  if v_quota is not null and p_quantity > v_quota then raise exception 'reseller_quota:%', v_quota; end if;

  if v_var.provider_connector_id is null then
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
    if v_need > 0 then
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
  return jsonb_build_object('order_id', v_order, 'existing', false);
end;
$$;

-- ---------------------------------------------------------------------
-- 6) จ่ายตรง QR/บัตร: สร้างออเดอร์รอจ่าย — ไม่จอง ไม่แตะสต๊อก (ตัดหลังเงินเข้าใน mark_order_paid)
--    ตรวจของ "ตอนนี้" ไว้ก่อนเพื่อไม่ให้ลูกค้าจ่ายเงินทั้งที่รู้อยู่แล้วว่าของไม่พอ
-- ---------------------------------------------------------------------
create function public.premium_place_direct(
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
  if v_var.form_template_id is null or v_var.delivery_mode <> 'inventory' or v_var.sale_type <> 'instant' then
    raise exception 'not_instant';
  end if;
  v_quota := public.premium_quota_left(p_user, p_variant);
  if v_quota is not null and p_quantity > v_quota then raise exception 'reseller_quota:%', v_quota; end if;

  if v_var.provider_connector_id is null then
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
create function public.premium_renew_unit(p_user uuid, p_email text, p_unit uuid, p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u record; it record; o record; v record; s record; v_order uuid; v_payment uuid; v_until timestamptz;
  v_price record; v_amount bigint;
begin
  if p_user is null then raise exception 'login_required'; end if;
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then raise exception 'idempotency_required'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;

  select * into u from public.inventory where id = p_unit for update;
  if not found or u.status <> 'delivered' or u.delivered_order_item_id is null then raise exception 'unit_not_found'; end if;
  select id, order_id, variant_id, snapshot into it from public.order_items where id = u.delivered_order_item_id;
  select id, user_id into o from public.orders where id = it.order_id;
  if it.snapshot is null or o.user_id is distinct from p_user then raise exception 'unit_not_found'; end if;
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;

  select pv.*, p.status as product_status into v
    from public.product_variants pv join public.products p on p.id = pv.product_id where pv.id = u.variant_id;
  if not v.renewable or v.duration_days is null or v.expiry_mode = 'none' or not v.active
     or v.product_status not in ('active', 'out_of_stock') or u.set_id is null then
    raise exception 'renew_unavailable';
  end if;
  select * into s from public.stock_sets where id = u.set_id;
  v_until := greatest(coalesce(u.account_expires_at, now()), now()) + make_interval(days => v.duration_days);
  if s.status <> 'active' or (s.expires_at is not null and s.expires_at < v_until) then
    raise exception 'renew_set_ends';
  end if;

  select * into v_price from public.premium_price_for(p_user, u.variant_id);
  v_amount := v_price.unit_price - floor(v_price.unit_price * v_price.vip_percent / 100.0)::bigint;
  insert into public.orders (user_id, email, subtotal_satang, discount_satang, amount_satang, cost_satang,
                             payment_method, idempotency_key)
  values (p_user, lower(trim(p_email)), v_price.unit_price, v_price.unit_price - v_amount, v_amount, 0, 'wallet',
          p_idempotency_key)
  returning id into v_order;
  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang,
                                  delivery_mode_snapshot, requires_delivery_login, snapshot, renewal_of, renews_unit_id)
  values (v_order, u.variant_id, 1, v_price.unit_price, 0, 'inventory', true,
          it.snapshot || jsonb_build_object('renew_until', v_until, 'renew_slot', u.slot,
                                            'renew_of_order', it.order_id, 'unit_price_satang', v_price.unit_price,
                                            'price_tier', v_price.tier),
          it.id, p_unit);
  insert into public.payments (order_id, method, provider, status, amount_satang)
  values (v_order, 'wallet', 'wallet', 'pending', v_amount)
  returning id into v_payment;
  if not public.pay_order_with_wallet(v_order, p_user, v_payment) then raise exception 'payment_failed'; end if;
  return jsonb_build_object('order_id', v_order, 'existing', false, 'renew_until', v_until);
end;
$$;

-- ---------------------------------------------------------------------
-- 6) รายการที่จ่ายแล้วแต่รอของ: ส่งเมื่อเติมสต๊อก (เรียกหลังเพิ่มสต๊อก / cron / ปุ่ม "ส่งตอนนี้")
-- ---------------------------------------------------------------------
create function public.premium_fulfil_waiting(p_variant uuid default null, p_item uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare r record; v_have integer; v_done integer := 0;
begin
  for r in
    select i.id, i.order_id, i.quantity, o.user_id, o.order_no, i.snapshot
      from public.order_items i join public.orders o on o.id = i.order_id
     where i.delivery_note = 'paid_no_stock' and i.delivered_at is null and o.status = 'processing'
       and (p_variant is null or i.variant_id = p_variant) and (p_item is null or i.id = p_item)
     order by o.paid_at, i.id
     for update of i skip locked
  loop
    select count(*) into v_have from public.inventory where delivered_order_item_id = r.id;
    if v_have < r.quantity and public.premium_allocate(r.id, r.quantity - v_have) = 0 then continue; end if;
    update public.order_items set delivered_at = now(), delivery_note = null where id = r.id;
    if not exists (select 1 from public.order_items
                    where order_id = r.order_id and delivered_at is null and coalesce(delivery_note, '') <> 'refunded') then
      update public.orders set status = 'delivered', delivered_at = now() where id = r.order_id and status = 'processing';
    end if;
    if r.user_id is not null then
      insert into public.notifications (user_id, type, title, body, link)
      values (r.user_id, 'order', 'สินค้าพร้อมแล้ว ' || r.order_no,
              coalesce(r.snapshot ->> 'product_name', '') || ' ส่งให้แล้ว ดูข้อมูลได้ที่หน้าคำสั่งซื้อ',
              '/account/orders/' || r.order_id);
    end if;
    v_done := v_done + 1;
  end loop;
  return v_done;
end;
$$;

-- คืนเงินเป็นยอดเงินให้รายการที่ส่งไม่ได้ (รอของ / ผู้ให้บริการออกให้ไม่ได้) — แอดมินกดจากงานค้าง
create function public.premium_refund_item(p_actor uuid, p_item uuid, p_note text default null)
returns bigint language plpgsql security definer set search_path = '' as $$
declare it record; o record; v_amount bigint; v_items integer;
begin
  select * into it from public.order_items where id = p_item for update;
  if not found or it.snapshot is null then raise exception 'item_not_found'; end if;
  select * into o from public.orders where id = it.order_id for update;
  if it.delivered_at is not null or coalesce(it.delivery_note, '') not in ('paid_no_stock', 'provider_pending')
     or o.status <> 'processing' then
    raise exception 'refund_not_allowed';
  end if;
  if exists (select 1 from public.inventory where delivered_order_item_id = p_item) then raise exception 'refund_not_allowed'; end if;
  if o.user_id is null then raise exception 'refund_needs_account'; end if;
  select count(*) into v_items from public.order_items where order_id = o.id;
  v_amount := case when v_items = 1 then o.amount_satang
                   else floor(o.amount_satang::numeric * it.unit_price_satang * it.quantity / nullif(o.subtotal_satang, 0))::bigint end;
  perform public.wallet_apply(o.user_id, v_amount, 'refund', o.id, 'คืนเงิน ' || o.order_no, p_actor);
  update public.order_items set delivery_note = 'refunded' where id = p_item;
  update public.outbox set status = 'done', done_at = now(), last_error = 'คืนเงินแล้ว'
   where kind = 'provider_allocate' and ref_id = p_item and status in ('pending', 'failed');
  if not exists (select 1 from public.order_items
                  where order_id = o.id and delivered_at is null and coalesce(delivery_note, '') <> 'refunded') then
    update public.orders
       set status = case when exists (select 1 from public.order_items where order_id = o.id and delivered_at is not null)
                         then 'delivered'::public.order_status else 'refunded'::public.order_status end
     where id = o.id;
  end if;
  insert into public.notifications (user_id, type, title, body, link)
  values (o.user_id, 'order', 'คืนเงินคำสั่งซื้อ ' || o.order_no,
          'คืน ฿' || public.baht(v_amount) || ' เข้ายอดเงินแล้ว' || coalesce(' · ' || nullif(trim(p_note), ''), ''),
          '/account/orders/' || o.id);
  return v_amount;
end;
$$;

-- ---------------------------------------------------------------------
-- 5) ผู้ให้บริการออกสิทธิ์ให้แล้ว: บันทึกหน่วย (เข้ารหัสมาแล้วจาก API) + ส่งมอบ — ทำซ้ำได้ (ส่งแล้ว = false)
--    p_units = [{ "ciphertext": "...", "expires_at": "..."? }]
-- ---------------------------------------------------------------------
create function public.premium_provider_deliver(p_item uuid, p_units jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare it record; o record; v record; u jsonb; v_have integer; v_new uuid;
begin
  select * into it from public.order_items where id = p_item for update;
  if not found then raise exception 'item_not_found'; end if;
  if it.delivered_at is not null or coalesce(it.delivery_note, '') <> 'provider_pending' then return false; end if;
  select * into o from public.orders where id = it.order_id;
  select * into v from public.product_variants where id = it.variant_id;
  select count(*) into v_have from public.inventory where delivered_order_item_id = p_item;
  if v_have + jsonb_array_length(coalesce(p_units, '[]'::jsonb)) < it.quantity then raise exception 'provider_incomplete'; end if;
  for u in select * from jsonb_array_elements(p_units) loop
    exit when v_have >= it.quantity;
    insert into public.inventory (variant_id, secret_ciphertext, status, structured_delivery, reserved_order_id,
                                  delivered_order_item_id, delivered_at, account_expires_at)
    values (it.variant_id, u ->> 'ciphertext', 'delivered', true, o.id, p_item, now(),
            coalesce(nullif(u ->> 'expires_at', '')::timestamptz,
                     case when v.expiry_mode = 'from_paid' then now() + make_interval(days => coalesce(v.duration_days, 0)) end))
    returning id into v_new;
    insert into public.inventory_events (inventory_id, order_id, kind, note)
    values (v_new, o.id, 'allocated', 'ได้รับจากผู้ให้บริการ');
    v_have := v_have + 1;
  end loop;
  update public.order_items set delivered_at = now(), delivery_note = null where id = p_item;
  if not exists (select 1 from public.order_items
                  where order_id = o.id and delivered_at is null and coalesce(delivery_note, '') <> 'refunded') then
    update public.orders set status = 'delivered', delivered_at = now() where id = o.id and status = 'processing';
  end if;
  if o.user_id is not null then
    insert into public.notifications (user_id, type, title, body, link)
    values (o.user_id, 'order', 'สินค้าพร้อมแล้ว ' || o.order_no, 'ดูข้อมูลการใช้งานได้ที่หน้าคำสั่งซื้อ',
            '/account/orders/' || o.id);
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- 3) แจ้งหมดอายุ: จอที่สิทธิ์จะหมดภายใน p_days วัน → แจ้งเตือนในเว็บ (+ คิวอีเมลถ้า p_email) ครั้งเดียว
-- ---------------------------------------------------------------------
create function public.premium_expiry_reminders(p_days integer, p_email boolean default true)
returns integer language plpgsql security definer set search_path = '' as $$
declare r record; v_n integer := 0;
begin
  for r in
    select i.id, i.slot, i.account_expires_at, o.user_id, o.id as order_id, it.snapshot
      from public.inventory i
      join public.order_items it on it.id = i.delivered_order_item_id
      join public.orders o on o.id = it.order_id
     where i.status = 'delivered' and it.snapshot is not null and o.user_id is not null
       and i.expiry_reminded_at is null and i.account_expires_at is not null
       and i.account_expires_at > now() and i.account_expires_at <= now() + make_interval(days => greatest(p_days, 1))
     order by i.account_expires_at
     limit 500
     for update of i skip locked
  loop
    update public.inventory set expiry_reminded_at = now() where id = r.id;
    insert into public.notifications (user_id, type, title, body, link)
    values (r.user_id, 'renewal',
            coalesce(r.snapshot ->> 'product_name', 'สินค้า') || ' ใกล้หมดอายุ',
            coalesce(r.snapshot ->> 'variant_name', '') || coalesce(' · จอ ' || r.slot, '') || ' หมดอายุ '
              || to_char(r.account_expires_at + interval '7 hours', 'DD/MM/YYYY HH24:MI') || ' น. ต่ออายุหรือซื้อซ้ำได้ที่สินค้าของฉัน',
            '/account/packages');
    if p_email then
      insert into public.outbox (kind, ref_id) values ('unit_expiring', r.id)
      on conflict (kind, ref_id) do update set status = 'pending', attempts = 0, next_at = now(), last_error = null, done_at = null;
    end if;
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

-- ---------------------------------------------------------------------
-- ค่าตั้งเริ่มต้น (แก้ที่หลังบ้าน /admin/settings/<key>)
-- ---------------------------------------------------------------------
insert into public.store_settings (key, value, is_public) values
  ('premium', '{"direct_promptpay": false, "direct_card": false}'::jsonb, true),
  ('premium_ops', '{"remind_days": 3, "remind_email": true, "report_enabled": false, "report_emails": "", "report_frequency": "daily"}'::jsonb, false),
  ('telegram', '{"enabled": false, "chat_id": "", "on_order_paid": true, "on_low_stock": true, "on_claim": true, "on_delivery_failed": true, "on_paid_no_stock": true, "on_report": true}'::jsonb, false)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------
-- สิทธิ์เรียกฟังก์ชัน: เฉพาะ API (service_role)
-- ---------------------------------------------------------------------
revoke execute on function public.is_reseller(uuid) from public, anon, authenticated;
revoke execute on function public.premium_price_for(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.premium_quota_left(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.queue_telegram(text, text) from public, anon, authenticated;
revoke execute on function public.premium_allocate(uuid, integer) from public, anon, authenticated;
revoke execute on function public.premium_place_direct(uuid, text, uuid, integer, text, public.payment_method, jsonb, jsonb) from public, anon, authenticated;
revoke execute on function public.premium_renew_unit(uuid, text, uuid, text) from public, anon, authenticated;
revoke execute on function public.premium_fulfil_waiting(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.premium_refund_item(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.premium_provider_deliver(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.premium_expiry_reminders(integer, boolean) from public, anon, authenticated;
grant execute on function public.is_reseller(uuid) to service_role;
grant execute on function public.premium_price_for(uuid, uuid) to service_role;
grant execute on function public.premium_quota_left(uuid, uuid) to service_role;
grant execute on function public.queue_telegram(text, text) to service_role;
grant execute on function public.premium_allocate(uuid, integer) to service_role;
grant execute on function public.premium_place_direct(uuid, text, uuid, integer, text, public.payment_method, jsonb, jsonb) to service_role;
grant execute on function public.premium_renew_unit(uuid, text, uuid, text) to service_role;
grant execute on function public.premium_fulfil_waiting(uuid, uuid) to service_role;
grant execute on function public.premium_refund_item(uuid, uuid, text) to service_role;
grant execute on function public.premium_provider_deliver(uuid, jsonb) to service_role;
grant execute on function public.premium_expiry_reminders(integer, boolean) to service_role;
