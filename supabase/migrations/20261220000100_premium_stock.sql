-- =====================================================================
-- ระบบขายและส่งแอปพรีเมียมอัตโนมัติ (ระยะ 1) — โค้ดฝั่ง API: src/modules/premium/
--   สินค้า → แพ็กเกจ (product_variants) → รอบรับเข้า (stock_receipts) → ชุดสต๊อก (stock_sets) → หน่วยขายรายจอ (inventory)
--   ซื้อทันที (buy_now): ตรวจ + หยิบสต๊อก + หักเงิน + ส่งมอบ ในธุรกรรมเดียว ไม่มีการจองสต๊อกล่วงหน้า
-- ข้อมูลเดิมไม่เปลี่ยน: แพ็กเกจที่ไม่ได้ตั้งแม่แบบ (form_template_id = null) ทำงานแบบเดิมทุกอย่าง
-- =====================================================================

-- ---------------------------------------------------------------------
-- แม่แบบฟอร์ม (นำกลับมาใช้ซ้ำได้หลายแพ็กเกจ)
--   fields: [{ key, kind, label, required, audience: 'stock' | 'buyer', deliver, per_slot, sort }]
--   kind: email / password / slot / pin / expires_at / invite_link / code / note / text
-- ---------------------------------------------------------------------
create table public.form_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  fields jsonb not null default '[]'::jsonb check (jsonb_typeof(fields) = 'array'),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.form_templates enable row level security;
grant select, insert, update, delete on public.form_templates to service_role;

-- ---------------------------------------------------------------------
-- คลังกฎและวิธีใช้งาน (แก้ได้ที่หลังบ้าน → ทรัพยากร rule_sets)
--   phase: before = แสดงก่อนซื้อ · after = หลังซื้อ · both = ทั้งสองช่วง
--   version เพิ่มเองทุกครั้งที่แก้ (ออเดอร์เก็บสำเนาข้อความ + version ตอนซื้อไว้แล้ว)
-- ---------------------------------------------------------------------
create table public.rule_sets (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(title) between 1 and 120),
  body text not null check (length(body) between 1 and 5000),
  phase text not null default 'after' check (phase in ('before', 'after', 'both')),
  active boolean not null default true,
  sort integer not null default 0,
  version integer not null default 1,
  updated_at timestamptz not null default now()
);
alter table public.rule_sets enable row level security;
grant select, insert, update, delete on public.rule_sets to service_role;

create function public.rule_sets_bump_version() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.title is distinct from old.title or new.body is distinct from old.body or new.phase is distinct from old.phase then
    new.version := old.version + 1;
  end if;
  new.updated_at := now();
  return new;
end;
$$;
create trigger rule_sets_version before update on public.rule_sets
for each row execute function public.rule_sets_bump_version();
create trigger rule_sets_audit after insert or update or delete on public.rule_sets
for each row execute function public.audit_row();
create trigger form_templates_audit after insert or update or delete on public.form_templates
for each row execute function public.audit_row();

-- ---------------------------------------------------------------------
-- ตั้งค่าแพ็กเกจแบบพรีเมียม
--   form_template_id ไม่ว่าง = ขายผ่าน "ซื้อทันที" + ส่งมอบตามแม่แบบ
--   expiry_mode: none / fixed (ตามวันหมดอายุของชุด) / from_paid (นับจากชำระสำเร็จ duration_days วัน)
-- ---------------------------------------------------------------------
alter table public.product_variants
  add column form_template_id uuid references public.form_templates (id) on delete restrict,
  add column rule_set_ids uuid[] not null default '{}',
  add column expiry_mode text not null default 'none' check (expiry_mode in ('none', 'fixed', 'from_paid')),
  add column claim_days integer check (claim_days is null or claim_days between 0 and 365);

-- ---------------------------------------------------------------------
-- รอบรับเข้า (ต้นทาง ต้นทุน หมายเหตุหลังบ้าน + ข้อความถึงลูกค้าเฉพาะรอบนี้)
-- client_key = รหัสที่หน้าเว็บสุ่มตอนเปิดฟอร์ม → กดบันทึกซ้ำได้รอบเดิม ไม่สร้างใหม่
-- ---------------------------------------------------------------------
create table public.stock_receipts (
  id uuid primary key default gen_random_uuid(),
  variant_id uuid not null references public.product_variants (id) on delete restrict,
  client_key text not null unique check (length(client_key) between 8 and 100),
  received_at date not null default (now() at time zone 'Asia/Bangkok')::date,
  source text check (source is null or length(source) <= 120),
  cost_satang bigint not null default 0 check (cost_satang >= 0),
  note text check (note is null or length(note) <= 1000),
  customer_note text check (customer_note is null or length(customer_note) <= 1000),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index stock_receipts_variant_idx on public.stock_receipts (variant_id, created_at desc);
alter table public.stock_receipts enable row level security;
grant select, insert, update on public.stock_receipts to service_role;

-- ---------------------------------------------------------------------
-- ชุดสต๊อก = 1 ฟอร์ม (ข้อมูลร่วมกรอกครั้งเดียว แล้วแตกเป็นหน่วยรายจอใน inventory)
--   fields = สำเนาช่องของแม่แบบตอนสร้าง (แก้แม่แบบภายหลังไม่ทำให้ชุดเดิมพัง)
--   data_ciphertext = ค่าที่กรอก (เข้ารหัส) ไว้ให้แอดมินแก้/คัดลอกโครงได้
-- ---------------------------------------------------------------------
create table public.stock_sets (
  id uuid primary key default gen_random_uuid(),
  receipt_id uuid not null references public.stock_receipts (id) on delete restrict,
  variant_id uuid not null references public.product_variants (id) on delete restrict,
  client_key text not null unique check (length(client_key) between 8 and 100),
  form_no integer not null default 1 check (form_no between 1 and 200),
  fields jsonb not null,
  data_ciphertext text not null,
  expires_at timestamptz,
  status text not null default 'active' check (status in ('active', 'paused')),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index stock_sets_variant_idx on public.stock_sets (variant_id, status, expires_at);
create index stock_sets_receipt_idx on public.stock_sets (receipt_id);
alter table public.stock_sets enable row level security;
grant select, insert, update on public.stock_sets to service_role;

-- หน่วยขายรายจอ: ใช้ตาราง inventory เดิม (เข้ารหัส + ระบบเปิดดู reveal เดิม)
--   slot = จอ/ที่ 1–10 · null = "ไม่มีหมายเลขจอ" · จอเดียวกันซ้ำในชุดเดียวกันไม่ได้
alter table public.inventory
  add column set_id uuid references public.stock_sets (id) on delete restrict,
  add column slot smallint check (slot is null or slot between 1 and 10),
  add column missing_fields text[] not null default '{}';
create unique index inventory_set_slot_uniq on public.inventory (set_id, coalesce(slot, 0)) where set_id is not null;
create index inventory_set_idx on public.inventory (set_id, status);

-- ประวัติของแต่ละหน่วย (สร้าง / ขาย / พัก / แก้ / หมดอายุ) — ไม่เก็บค่าความลับ
create table public.inventory_events (
  id bigint generated always as identity primary key,
  inventory_id uuid references public.inventory (id) on delete cascade,
  set_id uuid references public.stock_sets (id) on delete cascade,
  order_id uuid references public.orders (id) on delete set null,
  kind text not null check (kind in ('created', 'sold', 'paused', 'resumed', 'edited', 'expired', 'review')),
  note text,
  actor_id uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index inventory_events_unit_idx on public.inventory_events (inventory_id, created_at desc);
create index inventory_events_set_idx on public.inventory_events (set_id, created_at desc);
alter table public.inventory_events enable row level security;
grant select, insert on public.inventory_events to service_role;
grant usage on sequence public.inventory_events_id_seq to service_role;

-- สำเนาตอนซื้อ (ชื่อแพ็กเกจ ราคา กฎ + version รูปแบบแสดงผล) และข้อมูลที่ลูกค้ากรอกก่อนซื้อ
alter table public.order_items
  add column snapshot jsonb,
  add column buyer_inputs jsonb;

-- ---------------------------------------------------------------------
-- จำนวนพร้อมขาย: ไม่นับหน่วยในชุดที่หมดอายุแล้ว (พัก/ร่าง/ขายแล้ว ไม่ใช่ available อยู่แล้ว)
-- ---------------------------------------------------------------------
create or replace function public.unit_sellable(p_set uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_set is null or exists (
    select 1 from public.stock_sets s where s.id = p_set and s.status = 'active' and (s.expires_at is null or s.expires_at > now())
  );
$$;

create or replace view public.variant_stock with (security_invoker = true) as
  select v.id as variant_id, v.product_id, v.low_stock_threshold,
         case when v.delivery_mode = 'inventory'
              then (select count(*) from public.inventory i
                     where i.variant_id = v.id and i.status = 'available' and public.unit_sellable(i.set_id))::integer
              else v.stock_counter end as available
    from public.product_variants v;

create or replace function public.public_variant_stock(p_product uuid)
returns table (variant_id uuid, available integer)
language sql stable security definer set search_path = '' as $$
  select v.id, case when v.delivery_mode = 'inventory'
                    then (select count(*) from public.inventory i
                           where i.variant_id = v.id and i.status = 'available' and public.unit_sellable(i.set_id))::integer
                    else v.stock_counter end
    from public.product_variants v where v.product_id = p_product and v.active;
$$;

-- ---------------------------------------------------------------------
-- ซื้อทันที: ทุกขั้นตอนอยู่ในธุรกรรมเดียว — ผิดพลาดจุดใด = ยกเลิกทั้งหมด (ไม่หักเงิน ไม่ตัดสต๊อก)
--   1) key เดิม → คืนออเดอร์เดิม  2) ตรวจแพ็กเกจ/จำนวน  3) หยิบหน่วย (ล็อก skip locked กันสองออเดอร์ได้หน่วยเดียวกัน)
--   4) สร้างออเดอร์ + ผูกหน่วย  5) หักเงิน (wallet_apply ล็อกแถวผู้ใช้ กันใช้เงินเกิน) + ส่งมอบ (mark_order_paid)
-- หยิบสต๊อก: ชุดที่มีครบจำนวนก่อน → หมดอายุใกล้สุดก่อน → ชุดเก่าก่อน · ชุดต้องไม่หมดอายุก่อนจบระยะเวลาแพ็กเกจ
-- ---------------------------------------------------------------------
create function public.buy_now(
  p_user uuid, p_email text, p_variant uuid, p_quantity integer, p_idempotency_key text,
  p_buyer_inputs jsonb default null, p_snapshot jsonb default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_var record; v_unit bigint; v_subtotal bigint; v_discount bigint := 0; v_payment uuid;
  v_ids uuid[] := '{}'; v_got uuid[]; v_set record; v_need integer; v_left integer; v_until timestamptz; v_item uuid;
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
  -- กดซ้ำพร้อมกันด้วย key เดิม: คำขอที่สองรอล็อกแพ็กเกจ แล้วเจอออเดอร์ของคำขอแรก → คืนออเดอร์เดิม
  select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
  if v_order is not null then return jsonb_build_object('order_id', v_order, 'existing', true); end if;
  if v_var.form_template_id is null or v_var.delivery_mode <> 'inventory' or v_var.sale_type <> 'instant' then
    raise exception 'not_instant';
  end if;

  -- ชุดต้องใช้ได้ครบตามระยะเวลาที่ประกาศขาย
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
    -- ของไม่พอ: แจ้งจำนวนที่เหลือจริง ไม่ซื้อบางส่วนให้เอง
    select count(*) into v_left from public.inventory i join public.stock_sets s on s.id = i.set_id
     where i.variant_id = p_variant and i.status = 'available' and s.status = 'active'
       and (s.expires_at is null or s.expires_at >= v_until);
    raise exception 'out_of_stock:%', v_left;
  end if;

  v_unit := public.clearance_price(p_variant);
  v_subtotal := v_unit * p_quantity;
  v_discount := floor(v_subtotal * public.current_vip_discount(p_user) / 100.0)::bigint; -- ราคาตามระดับสมาชิกเดิม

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
            'duration_days', v_var.duration_days, 'expiry_mode', v_var.expiry_mode, 'claim_days', v_var.claim_days),
          p_buyer_inputs)
  returning id into v_item;

  -- ผูกหน่วยกับออเดอร์ในธุรกรรมนี้ (คนอื่นไม่เห็นจนกว่า commit) แล้วจ่าย + ส่งมอบด้วยฟังก์ชันเดิม
  update public.inventory set status = 'reserved', reserved_order_id = v_order where id = any(v_ids);
  insert into public.payments (order_id, method, provider, status, amount_satang)
  values (v_order, 'wallet', 'wallet', 'pending', v_subtotal - v_discount)
  returning id into v_payment;
  if not public.pay_order_with_wallet(v_order, p_user, v_payment) then raise exception 'payment_failed'; end if;

  -- วันหมดอายุสิทธิ์ของแต่ละหน่วย + ประวัติ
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
revoke execute on function public.buy_now(uuid, text, uuid, integer, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.buy_now(uuid, text, uuid, integer, text, jsonb, jsonb) to service_role;

-- หน่วยในชุดที่หมดอายุ → expired (cron premium-expire) · ไม่แตะหน่วยที่ขายแล้ว
create function public.expire_stock_units() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  with x as (
    update public.inventory i set status = 'expired'
      from public.stock_sets s
     where s.id = i.set_id and i.status in ('available', 'draft', 'paused')
       and s.expires_at is not null and s.expires_at <= now()
    returning i.id, i.set_id
  ), ev as (
    insert into public.inventory_events (inventory_id, set_id, kind, note)
    select id, set_id, 'expired', 'เลยวันหมดอายุของชุด' from x returning 1
  )
  select count(*) into v_n from ev;
  return v_n;
end;
$$;
revoke execute on function public.expire_stock_units() from public, anon, authenticated;
grant execute on function public.expire_stock_units() to service_role;

-- ---------------------------------------------------------------------
-- บันทึกสต๊อกหลายฟอร์ม (API เข้ารหัสค่าแล้วส่งมา) — ทั้งหมดในธุรกรรมเดียว
--   รอบรับเข้า/ชุดที่ client_key เคยบันทึกแล้ว → ข้าม (กดบันทึกซ้ำไม่สร้างสต๊อกเพิ่ม)
--   p_sets: [{ client_key, form_no, fields, data_ciphertext, expires_at, units: [{ slot, ciphertext, ready, missing }] }]
-- ---------------------------------------------------------------------
create function public.premium_save_stock(p_actor uuid, p_variant uuid, p_receipt jsonb, p_sets jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_receipt uuid; v_receipt_variant uuid; v_set jsonb; v_set_id uuid; v_unit jsonb;
  v_new_sets integer := 0; v_old_sets integer := 0; v_units integer := 0; v_ready integer := 0; v_draft integer := 0;
begin
  insert into public.stock_receipts (variant_id, client_key, received_at, source, cost_satang, note, customer_note, created_by)
  values (p_variant, p_receipt ->> 'client_key', coalesce((p_receipt ->> 'received_at')::date, (now() at time zone 'Asia/Bangkok')::date),
          nullif(p_receipt ->> 'source', ''), coalesce((p_receipt ->> 'cost_satang')::bigint, 0),
          nullif(p_receipt ->> 'note', ''), nullif(p_receipt ->> 'customer_note', ''), p_actor)
  on conflict (client_key) do nothing;
  select id, variant_id into v_receipt, v_receipt_variant from public.stock_receipts where client_key = p_receipt ->> 'client_key';
  if v_receipt_variant <> p_variant then raise exception 'receipt_mismatch'; end if;

  for v_set in select value from jsonb_array_elements(p_sets) loop
    v_set_id := null;
    insert into public.stock_sets (receipt_id, variant_id, client_key, form_no, fields, data_ciphertext, expires_at, created_by)
    values (v_receipt, p_variant, v_set ->> 'client_key', (v_set ->> 'form_no')::integer, v_set -> 'fields',
            v_set ->> 'data_ciphertext', (v_set ->> 'expires_at')::timestamptz, p_actor)
    on conflict (client_key) do nothing
    returning id into v_set_id;
    if v_set_id is null then v_old_sets := v_old_sets + 1; continue; end if;
    v_new_sets := v_new_sets + 1;
    for v_unit in select value from jsonb_array_elements(v_set -> 'units') loop
      insert into public.inventory (variant_id, secret_ciphertext, status, structured_delivery, set_id, slot, missing_fields,
                                    batch_label, created_by)
      values (p_variant, v_unit ->> 'ciphertext',
              case when (v_unit ->> 'ready')::boolean then 'available' else 'draft' end::public.inventory_status,
              true, v_set_id, (v_unit ->> 'slot')::smallint,
              coalesce(array(select jsonb_array_elements_text(v_unit -> 'missing')), '{}'),
              'premium', p_actor);
      v_units := v_units + 1;
      if (v_unit ->> 'ready')::boolean then v_ready := v_ready + 1; else v_draft := v_draft + 1; end if;
    end loop;
    insert into public.inventory_events (inventory_id, set_id, kind, actor_id)
    select i.id, v_set_id, 'created', p_actor from public.inventory i where i.set_id = v_set_id;
  end loop;
  return jsonb_build_object('receipt_id', v_receipt, 'sets_created', v_new_sets, 'sets_existing', v_old_sets,
                            'units_created', v_units, 'ready', v_ready, 'draft', v_draft);
end;
$$;
revoke execute on function public.premium_save_stock(uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.premium_save_stock(uuid, uuid, jsonb, jsonb) to service_role;
