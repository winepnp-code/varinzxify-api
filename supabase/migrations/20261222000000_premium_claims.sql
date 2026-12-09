-- =====================================================================
-- แอปพรีเมียม: ปรับให้ตรงแผนเจ้าของ (src/modules/premium/README.md)
--   1) เคลมรายจอ: ลูกค้าแจ้ง → หน่วยเดิมรอตรวจ → "แอดมิน" เปลี่ยนเฉพาะหน่วยนั้น (หรือไม่อนุมัติ)
--      เก็บประวัติสิทธิ์เดิม (unit_id) กับสิทธิ์ใหม่ (replacement_unit_id) ในตาราง premium_claims
--      หน่วยเดิมที่ถูกแทนแล้วคงสถานะ review (ไม่กลับมาขายเอง) จนแอดมินตรวจ (อัปเดตหลายรายการ)
--   2) แจ้งเตือนใกล้หมด: จอว่างของแพ็กเกจ ≤ low_stock_threshold → แจ้งเตือนในเว็บถึงพนักงานที่ดูแลสต๊อก 1 ครั้ง
--      เติมกลับมามากกว่าเกณฑ์ = รีเซ็ต (หมดอีกครั้งแจ้งใหม่ได้)
--   3) ชนิดประวัติหน่วยใหม่ (อัปเดตหลายรายการ): reviewed / voided / expiry_set / rejected
-- =====================================================================

alter table public.inventory_events drop constraint inventory_events_kind_check;
alter table public.inventory_events add constraint inventory_events_kind_check
  check (kind in ('created', 'sold', 'paused', 'resumed', 'edited', 'expired', 'review', 'replaced', 'notified',
                  'reviewed', 'voided', 'expiry_set', 'rejected'));

-- ---------------------------------------------------------------------
-- 1) ประวัติเคลมรายจอ
-- ---------------------------------------------------------------------
create table public.premium_claims (
  id uuid primary key default gen_random_uuid(),
  unit_id uuid not null references public.inventory (id) on delete restrict,          -- สิทธิ์เดิม
  order_item_id uuid not null references public.order_items (id) on delete cascade,
  order_id uuid not null references public.orders (id) on delete cascade,
  user_id uuid references public.profiles (id) on delete set null,
  ticket_id uuid references public.support_tickets (id) on delete set null,
  reason text not null,
  status text not null default 'pending' check (status in ('pending', 'replaced', 'rejected')),
  replacement_unit_id uuid references public.inventory (id) on delete restrict,       -- สิทธิ์ใหม่
  admin_note text,
  decided_by uuid references public.profiles (id),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index premium_claims_pending_uniq on public.premium_claims (unit_id) where status = 'pending';
create index premium_claims_item_idx on public.premium_claims (order_item_id, created_at);
create index premium_claims_status_idx on public.premium_claims (status, created_at);
alter table public.premium_claims enable row level security;
grant select, insert, update on public.premium_claims to service_role;

-- ลูกค้าแจ้งเคลม (ภายใน claim_days) → หน่วยเดิม review + เคลม pending + ตั๋วในระบบแจ้งปัญหาเดิม
-- ไม่ส่งหน่วยทดแทนเองแล้ว: รอแอดมิน premium_replace_claim / premium_reject_claim
create or replace function public.premium_claim_unit(p_user uuid, p_unit uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u record; it record; o record; v_ticket uuid; v_ticket_no text; v_reason text;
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
  v_reason := left(coalesce(nullif(trim(p_reason), ''), 'ใช้งานไม่ได้'), 1000);

  update public.inventory set status = 'review' where id = p_unit;
  insert into public.inventory_events (inventory_id, set_id, order_id, kind, note, actor_id)
  values (p_unit, u.set_id, o.id, 'review', left(v_reason, 500), p_user);

  insert into public.support_tickets (user_id, email, order_id, subject, status)
  values (p_user, o.email, o.id,
          left('แจ้งเคลม ' || (it.snapshot ->> 'product_name') || coalesce(' จอ ' || u.slot, '') || ' (' || o.order_no || ')', 160),
          'open')
  returning id, ticket_no into v_ticket, v_ticket_no;
  insert into public.support_messages (ticket_id, author_id, body) values (v_ticket, p_user, v_reason);
  insert into public.warranty_claims (ticket_id, order_item_id, status) values (v_ticket, it.id, 'submitted');
  insert into public.premium_claims (unit_id, order_item_id, order_id, user_id, ticket_id, reason)
  values (p_unit, it.id, o.id, p_user, v_ticket, v_reason);

  return jsonb_build_object('ticket_no', v_ticket_no, 'replaced', false, 'replacement_id', null, 'order_id', o.id);
end;
$$;

-- แอดมินเปลี่ยนเฉพาะหน่วยที่แจ้งเคลม
--   p_unit = null → ระบบหยิบจอว่างให้ (แพ็กเกจเดียวกัน ชุดอื่นก่อน ชุดใช้ได้ไม่น้อยกว่าสิทธิ์เดิม)
--   p_unit = เลือกเอง → ต้องเป็นแพ็กเกจเดียวกันและว่าง
--   หน่วยเดิมคง review (ไม่กลับมาขาย) · บันทึกสิทธิ์เดิม/ใหม่ใน premium_claims · แจ้งลูกค้าในเว็บ (ไม่มีค่าความลับ)
create function public.premium_replace_claim(p_actor uuid, p_claim uuid, p_unit uuid default null, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c record; u record; it record; v_new uuid; v_set uuid; v_set_exp timestamptz; v_exp timestamptz; v_slot smallint;
begin
  select * into c from public.premium_claims where id = p_claim for update;
  if not found then raise exception 'claim_not_found'; end if;
  if c.status <> 'pending' then raise exception 'claim_not_pending'; end if;
  select * into u from public.inventory where id = c.unit_id;
  select id, snapshot into it from public.order_items where id = c.order_item_id;

  if p_unit is not null then
    select i.id, i.set_id, s.expires_at, i.slot into v_new, v_set, v_set_exp, v_slot
      from public.inventory i left join public.stock_sets s on s.id = i.set_id
     where i.id = p_unit and i.variant_id = u.variant_id and i.status = 'available'
     for update of i skip locked;
  else
    select i.id, i.set_id, s.expires_at, i.slot into v_new, v_set, v_set_exp, v_slot
      from public.inventory i join public.stock_sets s on s.id = i.set_id
     where i.variant_id = u.variant_id and i.status = 'available' and s.status = 'active'
       and (s.expires_at is null or (s.expires_at > now() and s.expires_at >= coalesce(u.account_expires_at, now())))
     order by (i.set_id is distinct from u.set_id) desc, s.expires_at asc nulls last, i.created_at
     limit 1
     for update of i skip locked;
  end if;
  if v_new is null then raise exception 'no_replacement'; end if;

  -- สิทธิ์ของลูกค้าเท่าเดิม (fixed = ตามบัญชีใหม่)
  v_exp := case when it.snapshot ->> 'expiry_mode' = 'fixed' then v_set_exp else u.account_expires_at end;
  update public.inventory
     set status = 'delivered', delivered_order_item_id = c.order_item_id, delivered_at = now(),
         reserved_order_id = c.order_id, account_expires_at = v_exp
   where id = v_new;
  insert into public.inventory_events (inventory_id, set_id, order_id, kind, note, actor_id)
  values (v_new, v_set, c.order_id, 'replaced', 'ทดแทนหน่วยที่แจ้งเคลม', p_actor);

  update public.premium_claims
     set status = 'replaced', replacement_unit_id = v_new, admin_note = left(p_note, 1000),
         decided_by = p_actor, decided_at = now()
   where id = p_claim;
  if c.ticket_id is not null then
    update public.support_tickets set status = 'resolved' where id = c.ticket_id;
    update public.warranty_claims
       set status = 'replaced', replaced_inventory_id = v_new, updated_at = now(),
           resolution_note = coalesce(left(p_note, 1000), 'ส่งข้อมูลชุดใหม่ให้แล้ว')
     where ticket_id = c.ticket_id;
  end if;
  if c.user_id is not null then
    insert into public.notifications (user_id, type, title, body, link)
    values (c.user_id, 'order', 'ส่งข้อมูลชุดใหม่ให้แล้ว',
            'รายการที่คุณแจ้งเคลม' || coalesce(' (จอ ' || u.slot || ')', '') || ' ได้รับข้อมูลชุดใหม่ เปิดดูได้ที่คำสั่งซื้อ',
            '/account/orders/' || c.order_id);
  end if;
  return jsonb_build_object('replacement_id', v_new, 'slot', v_slot, 'order_id', c.order_id);
end;
$$;

-- แอดมินไม่อนุมัติ → หน่วยเดิมกลับมาให้ลูกค้าใช้ตามเดิม (delivered) + แจ้งเหตุผล
create function public.premium_reject_claim(p_actor uuid, p_claim uuid, p_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare c record; u record;
begin
  select * into c from public.premium_claims where id = p_claim for update;
  if not found then raise exception 'claim_not_found'; end if;
  if c.status <> 'pending' then raise exception 'claim_not_pending'; end if;
  select * into u from public.inventory where id = c.unit_id for update;
  if u.status = 'review' then
    update public.inventory set status = 'delivered' where id = c.unit_id;
  end if;
  insert into public.inventory_events (inventory_id, set_id, order_id, kind, note, actor_id)
  values (c.unit_id, u.set_id, c.order_id, 'rejected', left(p_note, 500), p_actor);
  update public.premium_claims
     set status = 'rejected', admin_note = left(p_note, 1000), decided_by = p_actor, decided_at = now()
   where id = p_claim;
  if c.ticket_id is not null then
    update public.support_tickets set status = 'resolved' where id = c.ticket_id;
    update public.warranty_claims set status = 'rejected', resolution_note = left(p_note, 1000), updated_at = now()
     where ticket_id = c.ticket_id;
  end if;
  if c.user_id is not null then
    insert into public.notifications (user_id, type, title, body, link)
    values (c.user_id, 'order', 'ผลการตรวจเคลม', left('ไม่อนุมัติการเปลี่ยน: ' || p_note, 500), '/account/orders/' || c.order_id);
  end if;
  return jsonb_build_object('order_id', c.order_id);
end;
$$;
revoke execute on function public.premium_replace_claim(uuid, uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.premium_reject_claim(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.premium_replace_claim(uuid, uuid, uuid, text) to service_role;
grant execute on function public.premium_reject_claim(uuid, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 2) แจ้งเตือนใกล้หมด (ทุกแพ็กเกจที่ส่งจากสต๊อก)
-- ---------------------------------------------------------------------
alter table public.product_variants add column low_stock_alerted_at timestamptz;

create function public.inventory_low_stock_alert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v record; v_left integer;
begin
  select pv.id, pv.name, pv.low_stock_threshold, pv.low_stock_alerted_at, pv.form_template_id, pv.active, p.name as product_name
    into v
    from public.product_variants pv join public.products p on p.id = pv.product_id
   where pv.id = new.variant_id;
  if not found or not v.active then return null; end if;
  select count(*) into v_left from public.inventory where variant_id = new.variant_id and status = 'available';

  -- แจ้งเฉพาะตอนจอว่างลดลง (ขาย/พัก/ยกเลิก) ไม่แจ้งตอนเพิ่งเพิ่มสต๊อกร่าง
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
  elsif v_left > v.low_stock_threshold and v.low_stock_alerted_at is not null then
    update public.product_variants set low_stock_alerted_at = null where id = v.id;
  end if;
  return null;
end;
$$;
create trigger inventory_low_stock_alert
  after insert or update of status on public.inventory
  for each row execute function public.inventory_low_stock_alert();
