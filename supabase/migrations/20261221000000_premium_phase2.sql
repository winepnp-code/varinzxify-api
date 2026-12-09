-- =====================================================================
-- แอปพรีเมียม ระยะ 2 (src/modules/premium/README.md)
--   1) คิวแจ้งเตือน outbox: ใส่คิวในธุรกรรมเดียวกับการซื้อ → ตัวทำงาน (cron outbox) ส่งอีเมล/แจ้งเตือนทีหลัง
--      ส่งไม่สำเร็จ = ลองใหม่แบบเว้นระยะ ไม่กระทบเงิน/สต๊อก/การส่งมอบ
--   2) แจ้งเคลมหน่วยจากการ์ดรับสินค้า → หน่วยเดิมเป็น review + ส่งหน่วยทดแทนจากชุดอื่นอัตโนมัติ (ถ้ามีของ)
--      เปิดตั๋วในระบบแจ้งปัญหาเดิม (support_tickets + warranty_claims) ให้แอดมินเห็นที่เดิม
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) outbox
-- ---------------------------------------------------------------------
create table public.outbox (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('order_paid')),
  ref_id uuid not null,
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'failed')),
  attempts integer not null default 0,
  next_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  done_at timestamptz,
  unique (kind, ref_id)
);
create index outbox_due_idx on public.outbox (next_at) where status = 'pending';
alter table public.outbox enable row level security;
grant select, insert, update on public.outbox to service_role;

-- ออเดอร์แอปพรีเมียม (มี snapshot) → ใส่คิว "ชำระแล้ว" ในธุรกรรมเดียวกับ buy_now (rollback = ไม่มีคิว)
create function public.premium_queue_order() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.outbox (kind, ref_id) values ('order_paid', new.order_id) on conflict do nothing;
  return new;
end;
$$;
create trigger order_items_premium_outbox after insert on public.order_items
  for each row when (new.snapshot is not null) execute function public.premium_queue_order();

-- หยิบงานที่ถึงเวลา (skip locked: ตัวทำงานหลายตัวไม่หยิบซ้ำ) · งานค้าง processing เกิน 10 นาทีถือว่าตัวทำงานตาย หยิบใหม่ได้
-- p_ref = หยิบเฉพาะงานของรายการนั้น (หลังซื้อเสร็จ API ส่งแจ้งเตือนของออเดอร์ตัวเองทันที ไม่ทำงานของคนอื่น)
create function public.outbox_claim(p_limit integer default 20, p_ref uuid default null)
returns setof public.outbox language plpgsql security definer set search_path = '' as $$
begin
  return query
  update public.outbox o set status = 'processing', attempts = o.attempts + 1, next_at = now()
   where o.id in (
     select x.id from public.outbox x
      where ((x.status = 'pending' and x.next_at <= now())
         or (x.status = 'processing' and x.next_at <= now() - interval '10 minutes'))
        and (p_ref is null or x.ref_id = p_ref)
      order by x.id
      limit greatest(1, least(p_limit, 100))
      for update skip locked)
  returning o.*;
end;
$$;

-- จบงาน: สำเร็จ = done · ล้มเหลว = ลองใหม่ 2, 4, 8, 16 นาที · ครบ 5 ครั้ง = failed (แอดมินดูได้)
create function public.outbox_finish(p_id bigint, p_error text default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.outbox
     set status = case when p_error is null then 'done' when attempts >= 5 then 'failed' else 'pending' end,
         done_at = case when p_error is null then now() end,
         last_error = left(p_error, 500),
         next_at = case when p_error is null then next_at else now() + make_interval(mins => power(2, attempts)::integer) end
   where id = p_id and status = 'processing';
end;
$$;
revoke execute on function public.outbox_claim(integer, uuid) from public, anon, authenticated;
revoke execute on function public.outbox_finish(bigint, text) from public, anon, authenticated;
grant execute on function public.outbox_claim(integer, uuid) to service_role;
grant execute on function public.outbox_finish(bigint, text) to service_role;

-- ---------------------------------------------------------------------
-- 2) เคลมหน่วย + ส่งหน่วยทดแทน
-- ---------------------------------------------------------------------
alter table public.inventory_events drop constraint inventory_events_kind_check;
alter table public.inventory_events add constraint inventory_events_kind_check
  check (kind in ('created', 'sold', 'paused', 'resumed', 'edited', 'expired', 'review', 'replaced', 'notified'));

-- เจ้าของออเดอร์แจ้งปัญหาหน่วยที่ได้รับ (ภายในช่วงเคลม claim_days ของออเดอร์)
--   หน่วยเดิม → review · หาหน่วยทดแทน: แพ็กเกจเดียวกัน พร้อมขาย ชุดอื่นก่อน ชุดต้องใช้ได้นานไม่น้อยกว่าสิทธิ์เดิม
--   มีของ = ส่งทันที (เคลมสถานะ replaced) · ไม่มีของ = รอทีมงาน (submitted)
create function public.premium_claim_unit(p_user uuid, p_unit uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u record; it record; o record; v_new uuid; v_new_set_exp timestamptz; v_ticket uuid; v_ticket_no text; v_exp timestamptz;
begin
  select * into u from public.inventory where id = p_unit for update;
  if not found then raise exception 'unit_not_found'; end if;
  if u.status = 'review' then raise exception 'claim_exists'; end if;
  if u.status <> 'delivered' or u.delivered_order_item_id is null then raise exception 'unit_not_found'; end if;
  select id, order_id, snapshot into it from public.order_items where id = u.delivered_order_item_id;
  if it.snapshot is null then raise exception 'unit_not_found'; end if;
  select id, user_id, email, order_no, paid_at into o from public.orders where id = it.order_id;
  if o.user_id is distinct from p_user then raise exception 'unit_not_found'; end if;
  if (it.snapshot ->> 'claim_days') is null or o.paid_at is null
     or o.paid_at + make_interval(days => (it.snapshot ->> 'claim_days')::integer) < now() then
    raise exception 'claim_closed';
  end if;

  update public.inventory set status = 'review' where id = p_unit;
  insert into public.inventory_events (inventory_id, set_id, order_id, kind, note, actor_id)
  values (p_unit, u.set_id, o.id, 'review', left(p_reason, 500), p_user);

  select i.id, s.expires_at into v_new, v_new_set_exp
    from public.inventory i join public.stock_sets s on s.id = i.set_id
   where i.variant_id = u.variant_id and i.status = 'available' and s.status = 'active'
     and (s.expires_at is null or (s.expires_at > now() and s.expires_at >= coalesce(u.account_expires_at, now())))
   order by (i.set_id is distinct from u.set_id) desc, s.expires_at asc nulls last, i.created_at
   limit 1
   for update of i skip locked;

  if v_new is not null then
    -- สิทธิ์ของลูกค้าเท่าเดิม (fixed = ตามบัญชีใหม่ ซึ่งไม่น้อยกว่าเดิม)
    v_exp := case when it.snapshot ->> 'expiry_mode' = 'fixed' then v_new_set_exp else u.account_expires_at end;
    update public.inventory
       set status = 'delivered', delivered_order_item_id = it.id, delivered_at = now(),
           reserved_order_id = o.id, account_expires_at = v_exp
     where id = v_new;
    insert into public.inventory_events (inventory_id, set_id, order_id, kind, note, actor_id)
    select v_new, i.set_id, o.id, 'replaced', 'ทดแทนหน่วยที่แจ้งเคลม', p_user from public.inventory i where i.id = v_new;
  end if;

  insert into public.support_tickets (user_id, email, order_id, subject, status)
  values (p_user, o.email, o.id, left('แจ้งเคลม ' || (it.snapshot ->> 'product_name') || ' (' || o.order_no || ')', 160),
          case when v_new is null then 'open' else 'resolved' end::public.ticket_status)
  returning id, ticket_no into v_ticket, v_ticket_no;
  insert into public.support_messages (ticket_id, author_id, body)
  values (v_ticket, p_user, left(coalesce(nullif(trim(p_reason), ''), 'ใช้งานไม่ได้'), 4000));
  insert into public.warranty_claims (ticket_id, order_item_id, status, replaced_inventory_id, resolution_note)
  values (v_ticket, it.id, case when v_new is null then 'submitted' else 'replaced' end::public.claim_status, v_new,
          case when v_new is null then null else 'ระบบส่งหน่วยทดแทนอัตโนมัติ' end);

  return jsonb_build_object('ticket_no', v_ticket_no, 'replaced', v_new is not null, 'replacement_id', v_new, 'order_id', o.id);
end;
$$;
revoke execute on function public.premium_claim_unit(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.premium_claim_unit(uuid, uuid, text) to service_role;
