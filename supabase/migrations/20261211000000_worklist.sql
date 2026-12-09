-- งานค้างใน Dashboard + สินค้าพรีออเดอร์ / สั่งทำ
--   preorder       : สั่งได้แม้สต๊อกหมด → เข้าคิว → เติมสต๊อก (โหมด inventory) แล้วระบบส่งให้คิวตามลำดับอัตโนมัติ
--   made_to_order  : ไม่ใช้สต๊อก มีระยะเวลาทำ (lead_days) → ทุกออเดอร์เข้ารายการงานค้างจนแอดมินส่งมอบ

create type public.sale_type as enum ('instant', 'preorder', 'made_to_order');

alter table public.product_variants
  add column if not exists sale_type public.sale_type not null default 'instant',
  add column if not exists lead_days_min integer check (lead_days_min is null or lead_days_min between 0 and 365),
  add column if not exists lead_days_max integer check (lead_days_max is null or lead_days_max between 0 and 365);

-- จดว่าการจองตัดตัวนับสต๊อกไปจริงไหม (พรีออเดอร์/สั่งทำอาจไม่ได้ตัด) — คืนสต๊อกเฉพาะที่ตัดไปจริง
alter table public.order_items add column if not exists counter_reserved boolean not null default false;
update public.order_items i set counter_reserved = true
  from public.orders o, public.product_variants v
 where o.id = i.order_id and v.id = i.variant_id and o.status = 'pending'
   and v.delivery_mode <> 'inventory' and v.stock_counter is not null and i.renewal_of is null;

create index if not exists order_items_waiting_idx on public.order_items (variant_id) where delivered_at is null;

create or replace function public.reserve_order_stock(p_order uuid, p_minutes integer default 15)
returns void language plpgsql security definer set search_path = '' as $$
declare v_item record; v_got integer; v_until timestamptz := now() + make_interval(mins => p_minutes);
begin
  for v_item in
    select i.id, i.variant_id, i.quantity, i.renewal_of, v.delivery_mode, v.sale_type
      from public.order_items i join public.product_variants v on v.id = i.variant_id
     where i.order_id = p_order
  loop
    if v_item.renewal_of is not null or v_item.sale_type = 'made_to_order' then
      continue; -- ต่ออายุ / สั่งทำ: ไม่ใช้สต๊อก
    elsif v_item.delivery_mode = 'inventory' then
      with picked as (
        select id from public.inventory
         where variant_id = v_item.variant_id and status = 'available'
         order by created_at
         limit v_item.quantity
         for update skip locked
      )
      update public.inventory inv
         set status = 'reserved', reserved_order_id = p_order, reserved_until = v_until
        from picked where inv.id = picked.id;
      get diagnostics v_got = row_count;
      -- พรีออเดอร์: ของไม่พอก็สั่งได้ ส่วนที่ขาดรอคิวเติมสต๊อก
      if v_got < v_item.quantity and v_item.sale_type <> 'preorder' then
        raise exception 'out_of_stock:%', v_item.variant_id;
      end if;
    else
      update public.product_variants set stock_counter = stock_counter - v_item.quantity
       where id = v_item.variant_id and stock_counter is not null and stock_counter >= v_item.quantity;
      if found then
        update public.order_items set counter_reserved = true where id = v_item.id;
      elsif v_item.sale_type <> 'preorder'
        and exists (select 1 from public.product_variants where id = v_item.variant_id and stock_counter is not null) then
        raise exception 'out_of_stock:%', v_item.variant_id;
      end if;
    end if;
  end loop;
  update public.orders set reserved_until = v_until where id = p_order;
end;
$$;

create or replace function public.release_order_stock(p_order uuid, p_status public.order_status default 'expired')
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_item record;
begin
  update public.orders set status = p_status, reserved_until = null where id = p_order and status = 'pending';
  if not found then return false; end if;
  update public.inventory set status = 'available', reserved_order_id = null, reserved_until = null
   where reserved_order_id = p_order and status = 'reserved';
  for v_item in
    select i.id, i.variant_id, i.quantity from public.order_items i
     where i.order_id = p_order and i.counter_reserved
  loop
    update public.product_variants set stock_counter = stock_counter + v_item.quantity
     where id = v_item.variant_id and stock_counter is not null;
    update public.order_items set counter_reserved = false where id = v_item.id;
  end loop;
  update public.payments set status = 'expired' where order_id = p_order and status = 'pending';
  return true;
end;
$$;

/* เหมือนเดิม + พรีออเดอร์/สั่งทำ: ติดป้ายรอ (preorder / made_to_order) แต่ยังบันทึกแพ็กเกจ ยอดขาย ดาว ตามปกติ */
create or replace function public.mark_order_paid(p_order uuid, p_payment uuid, p_amount bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype; v_item record; v_mult numeric; v_rules jsonb; v_all_auto boolean := true; v_days integer;
  v_got integer; v_more integer;
begin
  select * into v_order from public.orders where id = p_order for update;
  if not found then raise exception 'order_not_found'; end if;
  if v_order.status <> 'pending' then return false; end if;
  if v_order.amount_satang <> p_amount then raise exception 'amount_mismatch'; end if;

  update public.payments set status = 'successful' where id = p_payment and order_id = p_order;
  update public.orders set status = 'paid', paid_at = now(), reserved_until = null where id = p_order;

  for v_item in
    select i.id, i.quantity, i.renewal_of, v.id as variant_id, v.delivery_mode, v.duration_days, v.product_id, v.sale_type
      from public.order_items i join public.product_variants v on v.id = i.variant_id
     where i.order_id = p_order
  loop
    if v_item.renewal_of is not null then
      update public.order_items set delivered_at = now() where id = v_item.id;
    elsif v_item.sale_type = 'made_to_order' then
      v_all_auto := false;
      update public.order_items set delivery_note = 'made_to_order' where id = v_item.id;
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
        -- ของไม่พอ: พรีออเดอร์เข้าคิว / พร้อมส่งปกติรอแอดมิน — ระบบส่งให้เองเมื่อเติมสต๊อก (fulfil_waiting_items)
        v_all_auto := false;
        update public.order_items
           set delivery_note = case when v_item.sale_type = 'preorder' then 'preorder' else 'awaiting_stock' end
         where id = v_item.id;
      else
        update public.order_items set delivered_at = now() where id = v_item.id;
      end if;
    else
      v_all_auto := false; -- manual/provider: แอดมินหรือ job ส่งมอบต่อ
      if v_item.sale_type = 'preorder' then
        update public.order_items set delivery_note = 'preorder' where id = v_item.id;
      end if;
    end if;

    if v_item.duration_days is not null and v_order.user_id is not null then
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

    update public.products set sold_count = sold_count + v_item.quantity where id = v_item.product_id;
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
  return true;
end;
$$;

/* เติมสต๊อกแล้ว: ส่งของให้รายการที่รออยู่ (พรีออเดอร์ / รอสต๊อก) ตามลำดับเวลาชำระเงิน
   ส่งเฉพาะรายการที่ของพอครบจำนวน · ออเดอร์ที่ส่งครบทุกรายการ → delivered · คืนจำนวนรายการที่ส่ง */
create or replace function public.fulfil_waiting_items(p_variant uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_item record; v_got integer; v_done integer := 0; v_have integer; v_mode public.delivery_mode;
begin
  select delivery_mode into v_mode from public.product_variants where id = p_variant;
  if v_mode is distinct from 'inventory' then return 0; end if;
  for v_item in
    select i.id, i.order_id, i.quantity,
           (select count(*) from public.inventory x where x.delivered_order_item_id = i.id)::integer as already
      from public.order_items i join public.orders o on o.id = i.order_id
     where i.variant_id = p_variant and i.delivered_at is null
       and i.delivery_note in ('preorder', 'awaiting_stock') and o.status = 'processing'
     order by o.paid_at, i.id
     for update of i skip locked
  loop
    select count(*) into v_have from public.inventory where variant_id = p_variant and status = 'available';
    exit when v_have < v_item.quantity - v_item.already;
    with picked as (
      select id from public.inventory
       where variant_id = p_variant and status = 'available'
       order by created_at limit (v_item.quantity - v_item.already) for update skip locked
    )
    update public.inventory inv
       set status = 'delivered', reserved_order_id = v_item.order_id, delivered_order_item_id = v_item.id,
           delivered_at = now(), reserved_until = null
      from picked where inv.id = picked.id;
    get diagnostics v_got = row_count;
    if v_got + v_item.already < v_item.quantity then exit; end if;
    update public.order_items set delivered_at = now(), delivery_note = null where id = v_item.id;
    v_done := v_done + 1;
    if not exists (select 1 from public.order_items where order_id = v_item.order_id and delivered_at is null) then
      update public.orders set status = 'delivered', delivered_at = now()
       where id = v_item.order_id and status = 'processing';
    end if;
  end loop;
  return v_done;
end;
$$;

/* จำนวนงานค้างทุกคิว (ป้ายตัวเลขเมนูหลังบ้าน + การ์ดสรุป Dashboard) */
create or replace function public.admin_worklist_counts()
returns table (slips bigint, topups bigint, reviews bigint, redemptions bigint, tickets bigint, claims bigint,
               to_deliver bigint, made_to_order bigint, preorder bigint, low_stock bigint)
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
                          else v.stock_counter end, 2147483647) <= v.low_stock_threshold);
$$;

revoke execute on function public.fulfil_waiting_items(uuid) from public, anon, authenticated;
revoke execute on function public.admin_worklist_counts() from public, anon, authenticated;
grant select (sale_type, lead_days_min, lead_days_max) on public.product_variants to anon, authenticated;
