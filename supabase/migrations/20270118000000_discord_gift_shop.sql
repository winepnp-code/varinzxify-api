-- ร้านของตกแต่ง Discord เต็มรูปแบบ (ต่อยอด 20270105001800_discord_gifts.sql)
--   หมวด/ธีม/ลำดับจากผู้ให้บริการ · ราคาขายตั้งเป็นระดับ · คีย์และสวิตช์เปิดร้านตั้งจากหลังบ้านได้
--   ใช้โดย varinzxify-api/src/modules/discord-gifts/

alter table public.discord_gift_catalog
  add column kind text not null default 'decoration' check (kind in ('decoration','effect','nameplate','frame','bundle')),
  add column name_en text,
  add column category_id text,
  add column category text,
  add column position integer not null default 0,          -- ลำดับจากผู้ให้บริการ (น้อย = ใหม่กว่า)
  add column retail_satang integer check (retail_satang > 0), -- ราคาปลีกที่ผู้ให้บริการแนะนำ
  add column listed boolean not null default true,         -- false = ผู้ให้บริการเลิกขายแล้ว
  add column hidden boolean not null default false;        -- true = ร้านซ่อนชิ้นนี้เอง
create index discord_gift_catalog_browse on public.discord_gift_catalog (kind, position);

-- ร้านตั้งทับราคาอัตโนมัติรายระดับ (ชิ้นเดี่ยว/บันเดิล) · ไม่มีแถว หรือช่องราคาว่าง = ราคาอัตโนมัติ · active = false คือปิดขาย
create table public.discord_gift_tiers (
  scope text not null check (scope in ('single','bundle')),
  reference_satang integer not null check (reference_satang > 0),
  sale_satang integer check (sale_satang > 0),         -- ราคาปลีก
  reseller_satang integer check (reseller_satang > 0), -- ราคาส่งให้ตัวแทน (role reseller)
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (scope, reference_satang)
);

-- คีย์ Partner และสวิตช์เปิดหน้าร้าน (แถวเดียว) เข้ารหัสที่ API ก่อนบันทึก
create table public.discord_gift_connection (
  id boolean primary key default true check (id),
  api_key_enc text,
  webhook_secret_enc text,
  enabled boolean not null default false,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);

alter table public.discord_gift_tiers enable row level security;
alter table public.discord_gift_connection enable row level security;
revoke all on public.discord_gift_tiers, public.discord_gift_connection from public, anon, authenticated;
grant select, insert, update on public.discord_gift_tiers, public.discord_gift_connection to service_role;

-- บันทึกว่าใครแก้การเชื่อมต่อ โดยไม่เก็บค่าคีย์
create function public.audit_discord_gift_connection() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.audit_logs (actor_id, action, table_name)
  values (new.updated_by, 'discord_gift.connection.save', 'discord_gift_connection');
  return new;
end;
$$;
create trigger audit_discord_gift_connection after insert or update on public.discord_gift_connection
for each row execute function public.audit_discord_gift_connection();

-- ราคาปลีกอัตโนมัติจากทุนล่าสุด: ทุน + 15% (อย่างน้อย 24 บาท) ปัดขึ้นให้ลงท้ายด้วย 9 บาท
-- ไม่แพงกว่าราคาแนะนำของผู้ให้บริการ ถ้าราคาแนะนำยังให้กำไรถึง 24 บาท
create function public.discord_gift_auto_price(p_cost integer, p_retail integer) returns integer
language sql immutable set search_path = '' as $$
  select least((ceil((p_cost + greatest(2400, p_cost * 0.15) - 900) / 1000.0) * 1000 + 900)::integer,
    case when p_retail >= p_cost + 2400 then p_retail end);
$$;

-- ราคาส่งอัตโนมัติให้ตัวแทน: ทุน + 6% (อย่างน้อย 10 บาท) ปัดขึ้นทีละ 5 บาท
create function public.discord_gift_auto_reseller(p_cost integer) returns integer
language sql immutable set search_path = '' as $$
  select (ceil((p_cost + greatest(1000, p_cost * 0.06)) / 500.0) * 500)::integer;
$$;

-- ราคาขายจริงของ 1 ชิ้น: ราคาเฉพาะชิ้น (active) → ราคาที่ตั้งตามระดับ → ราคาอัตโนมัติ · ต่ำกว่าทุน/ซ่อน/เลิกขาย = null (ซื้อไม่ได้)
-- หน้าร้าน (view ด้านล่าง) และตอนหักเงิน (buy_discord_gift) ใช้ฟังก์ชันนี้ตัวเดียวกัน
-- p_reseller = true คือราคาส่ง (ไม่แพงกว่าราคาปลีกของชิ้นนั้นเสมอ)
create function public.discord_gift_price(c public.discord_gift_catalog, p_reseller boolean default false) returns integer
language sql stable security definer set search_path = '' as $$
  select price from (
    select case when p_reseller and retail is not null
      then least(retail, coalesce(case when not c.active then wholesale end, public.discord_gift_auto_reseller(c.cost_satang)))
      else retail end as price
    from (select case when c.active then c.sale_satang
      when c.reference_satang is not null and coalesce(t.active, true)
        then coalesce(t.sale_satang, public.discord_gift_auto_price(c.cost_satang, c.retail_satang)) end as retail, t.reseller_satang as wholesale
      from (select 1) one left join public.discord_gift_tiers t on t.reference_satang = c.reference_satang
       and t.scope = case when c.kind = 'bundle' then 'bundle' else 'single' end
    ) r
  ) p where c.listed and not c.hidden and price >= c.cost_satang;
$$;

create view public.discord_gift_shop with (security_invoker = true) as
  select c.*, public.discord_gift_price(c) as price_satang,
    public.discord_gift_price(c, true) as reseller_satang from public.discord_gift_catalog c;
revoke all on public.discord_gift_shop from public, anon, authenticated;
grant select on public.discord_gift_shop to service_role;

-- ธีมที่มีของขายในหมวดนั้น เรียงใหม่ก่อน → ตัวเลือก "ธีม" หน้าร้าน
create function public.discord_gift_categories(p_kind text default null)
returns table (id text, name text, items bigint)
language sql stable security definer set search_path = '' as $$
  select s.category_id, min(s.category), count(*) from public.discord_gift_shop s
   where s.price_satang is not null and s.category_id is not null and (p_kind is null or s.kind = p_kind)
   group by s.category_id order by min(s.position);
$$;

-- สรุประดับราคาทั้งหมดจากแคตตาล็อก + ราคาที่ร้านตั้ง → ตารางตั้งราคาในหลังบ้าน
create function public.discord_gift_tier_summary()
returns table (scope text, reference_satang integer, cost_satang integer, retail_satang integer,
  items bigint, auto_satang integer, sale_satang integer,
  auto_reseller_satang integer, reseller_satang integer, active boolean)
language sql stable security definer set search_path = '' as $$
  select g.scope, g.reference_satang, g.cost_satang, g.retail_satang, g.items,
         public.discord_gift_auto_price(g.cost_satang, g.retail_satang), t.sale_satang,
         public.discord_gift_auto_reseller(g.cost_satang), t.reseller_satang, coalesce(t.active, true)
    from (
      select case when c.kind = 'bundle' then 'bundle' else 'single' end as scope, c.reference_satang,
             max(c.cost_satang) as cost_satang, max(c.retail_satang) as retail_satang, count(*) as items
        from public.discord_gift_catalog c where c.listed and c.reference_satang is not null group by 1, 2
    ) g left join public.discord_gift_tiers t on t.scope = g.scope and t.reference_satang = g.reference_satang
   order by g.scope desc, g.reference_satang;
$$;

-- เหมือนเดิมทุกขั้น เปลี่ยนเฉพาะที่มาของราคาเป็น discord_gift_price() (ตัวแทนได้ราคาส่ง)
create or replace function public.buy_discord_gift(p_user uuid, p_email text, p_sku text, p_price integer, p_request text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_order uuid; v_item uuid; v_payment uuid; v_category uuid; v_product uuid; v_variant uuid;
  v_sku public.discord_gift_catalog%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('discord-order:' || p_user::text || ':' || p_request));
  select o.id into v_order from public.orders o join public.discord_gift_jobs j on j.order_id = o.id
    where o.user_id = p_user and o.idempotency_key = p_request;
  if found then return v_order; end if;
  select * into v_sku from public.discord_gift_catalog where sku = p_sku for update;
  if not found or v_sku.checked_at < now() - interval '15 minutes' then return null; end if;
  if public.discord_gift_price(v_sku, public.is_reseller(p_user)) is distinct from p_price then return null; end if;
  v_variant := v_sku.variant_id;
  if v_variant is null then
    insert into public.categories (slug, name, active) values ('discord-gifts-internal', 'ของตกแต่ง Discord', false)
      on conflict (slug) do update set active = false returning id into v_category;
    insert into public.products (category_id, slug, name, status)
      values (v_category, 'discord-gift-' || p_sku, v_sku.name, 'draft') returning id into v_product;
    insert into public.product_variants (product_id, code, name, sale_price_satang, delivery_mode, active, renewable)
      values (v_product, 'discord-gift', 'Discord Gift', coalesce(public.discord_gift_price(v_sku), p_price), 'manual', false, false) returning id into v_variant;
    update public.discord_gift_catalog set variant_id = v_variant where sku = p_sku;
  end if;
  insert into public.orders (user_id, email, subtotal_satang, amount_satang, cost_satang, payment_method, idempotency_key)
    values (p_user, lower(p_email), p_price, p_price, v_sku.cost_satang, 'wallet', p_request) returning id into v_order;
  insert into public.order_items (order_id, variant_id, unit_price_satang, unit_cost_satang, delivery_mode_snapshot, requires_delivery_login)
    values (v_order, v_variant, p_price, v_sku.cost_satang, 'manual', true) returning id into v_item;
  insert into public.payments (order_id, method, provider, amount_satang)
    values (v_order, 'wallet', 'wallet', p_price) returning id into v_payment;
  if not public.pay_order_with_wallet(v_order, p_user, v_payment) then raise exception 'payment_failed'; end if;
  update public.order_items set delivery_mode_snapshot = 'provider', delivery_note = 'discord_gift_pending' where id = v_item;
  insert into public.discord_gift_jobs(order_id, item_id, sku, partner_ref)
    values (v_order, v_item, p_sku, 'VZX-DG-' || v_order::text);
  return v_order;
end;
$$;

-- เจาะจงออเดอร์ได้ (ส่งทันทีหลังจ่าย / หน้าสถานะถามผลให้) และตามผลรายการ "รอตรวจสอบ" ต่ออีก 48 ชม.
drop function public.claim_discord_gifts();
create function public.claim_discord_gifts(p_order uuid default null) returns setof public.discord_gift_jobs
language sql security definer set search_path = '' as $$
  with due as (
    select order_id from public.discord_gift_jobs
    where (status in ('queued','processing') or (status = 'review' and created_at > now() - interval '48 hours'))
      and available_at <= now() and (p_order is null or order_id = p_order)
    order by available_at limit 8 for update skip locked
  )
  update public.discord_gift_jobs j set status = case when j.status = 'review' then 'review' else 'processing' end,
    lease = gen_random_uuid(), attempts = attempts + 1,
    available_at = now() + case when j.status = 'review' then interval '10 minutes' else interval '2 minutes' end
    from due where j.order_id = due.order_id returning j.*;
$$;
drop index public.discord_gift_jobs_due;
create index discord_gift_jobs_due on public.discord_gift_jobs(available_at) where status in ('queued','processing','review');

-- เหมือนเดิม เปลี่ยนเฉพาะเวลาถามผลรอบถัดไป: กำลังส่ง 20 วินาที · รอตรวจสอบ 10 นาที
create or replace function public.settle_discord_gift(p_ref text, p_status text, p_provider text, p_gift text, p_reason text, p_lease uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_job public.discord_gift_jobs%rowtype; v_order public.orders%rowtype;
begin
  if p_status not in ('processing','review','succeeded','refunded') or (p_status = 'succeeded' and p_gift is null) then return false; end if;
  select * into v_job from public.discord_gift_jobs where partner_ref = p_ref for update;
  if not found or v_job.status in ('succeeded','refunded') or (p_lease is not null and v_job.lease is distinct from p_lease)
    or (p_status = 'processing' and v_job.status = 'review') then return false; end if;
  select * into v_order from public.orders where id = v_job.order_id for update;
  if v_order.status not in ('paid','processing') then return false; end if;
  update public.discord_gift_jobs set status = p_status, provider_order = coalesce(p_provider, provider_order),
    gift_enc = p_gift, reason = p_reason, lease = null,
    available_at = now() + case when p_status = 'review' then interval '10 minutes' else interval '20 seconds' end
    where order_id = v_order.id;
  if p_status = 'succeeded' then
    insert into public.inventory (variant_id, secret_ciphertext, status, reserved_order_id, delivered_order_item_id, delivered_at)
      select variant_id, p_gift, 'delivered', v_order.id, id, now() from public.order_items where id = v_job.item_id;
    update public.order_items set delivered_at = now(), delivery_note = 'discord_gift_sent' where id = v_job.item_id;
    update public.orders set status = 'delivered', delivered_at = now() where id = v_order.id;
  elsif p_status = 'refunded' then
    perform public.wallet_apply(v_order.user_id, v_order.amount_satang, 'refund', v_order.id, 'คืนเงิน Discord Gift');
    update public.order_items set delivery_note = 'discord_gift_refunded' where id = v_job.item_id;
    update public.payments set status = 'refunded' where order_id = v_order.id and status = 'successful';
    update public.orders set status = 'refunded' where id = v_order.id;
  end if;
  if p_status in ('succeeded','refunded') then
    insert into public.notifications(user_id, type, title, link) values (v_order.user_id, 'order',
      case when p_status = 'succeeded' then 'ได้รับ Discord Gift แล้ว' else 'คืนเงิน Discord Gift เข้ากระเป๋าแล้ว' end,
      '/account/orders/' || v_order.id);
  end if;
  return true;
end;
$$;

revoke all on function public.audit_discord_gift_connection(), public.discord_gift_auto_price(integer, integer),
  public.discord_gift_auto_reseller(integer), public.discord_gift_price(public.discord_gift_catalog, boolean),
  public.discord_gift_categories(text), public.discord_gift_tier_summary(), public.claim_discord_gifts(uuid)
  from public, anon, authenticated;
grant execute on function public.discord_gift_auto_price(integer, integer), public.discord_gift_auto_reseller(integer),
  public.discord_gift_price(public.discord_gift_catalog, boolean),
  public.discord_gift_categories(text), public.discord_gift_tier_summary(), public.claim_discord_gifts(uuid) to service_role;
