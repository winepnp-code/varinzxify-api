-- =====================================================================
-- wePAY ครบ 3 ประเภท: เติมเกม (gtopup) · เติมเงินมือถือ/แพ็กเสริม (mtopup) · บัตรเงินสด/บัตรเกม (cashcard)
-- + ส่วนลดจาก wePAY + กฎกำไรที่เจ้าของร้านตั้งเอง + บันทึกการซิงก์ราคา
-- โค้ด: src/modules/game-topup/ (README.md) · ราคา: topup-pricing.ts · ซิงก์: wepay-sync.ts (cron ทุก 10 นาที)
-- =====================================================================

-- ค่าย/เกมที่นำเข้า แยกตามประเภท (รหัสค่ายซ้ำกันข้ามประเภทได้)
alter table public.game_topup_games
  add column type text not null default 'gtopup' check (type in ('gtopup', 'mtopup', 'cashcard'));
alter table public.game_topup_games drop constraint game_topup_games_pkey;
alter table public.game_topup_games add primary key (type, company_id);

-- ส่วนลด (อัตราผลตอบแทน) ที่ wePAY ให้ร้าน ต่อค่าย
--   payee_info = ถาม wePAY (type + pay_to_company + payee_info=true) · paid = คำนวณจาก total_amount ตอนจ่ายจริง
--   admin = เจ้าของร้านกรอกเอง (ชนะเสมอ ซิงก์ไม่ทับ)
create table public.wepay_rates (
  type text not null check (type in ('gtopup', 'mtopup', 'cashcard')),
  company_id text not null,
  discount_percent numeric(6, 3) not null default 0 check (discount_percent between 0 and 100),
  sof_min numeric(12, 2),
  sof_max numeric(12, 2),
  defined_amounts jsonb,
  source text not null default 'payee_info' check (source in ('payee_info', 'paid', 'admin')),
  synced_at timestamptz not null default now(),
  primary key (type, company_id)
);
alter table public.wepay_rates enable row level security;
grant select, insert, update, delete on public.wepay_rates to service_role;

-- กฎกำไร: company_id = '*' คือค่าเริ่มต้นของทั้งประเภท · รหัสค่าย = เฉพาะค่ายนั้น (ชนะค่าเริ่มต้น)
--   cost_plus = ทุนจริง (หลังส่วนลด) + กำไร · face_plus = ราคาหน้าบัตร + ค่าบริการ
--   round: none / baht (ปัดขึ้นเป็นบาท) / five (ปัดขึ้นทีละ 5 บาท) · cap_at_face = ไม่ขายเกินราคาหน้าบัตร
create table public.topup_pricing (
  type text not null check (type in ('gtopup', 'mtopup', 'cashcard')),
  company_id text not null default '*',
  mode text not null default 'cost_plus' check (mode in ('cost_plus', 'face_plus')),
  markup_percent numeric(6, 2) not null default 0 check (markup_percent between 0 and 300),
  markup_baht numeric(10, 2) not null default 0 check (markup_baht between 0 and 10000),
  round text not null default 'none' check (round in ('none', 'baht', 'five')),
  cap_at_face boolean not null default false,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (type, company_id)
);
alter table public.topup_pricing enable row level security;
grant select, insert, update, delete on public.topup_pricing to service_role;
create trigger topup_pricing_audit after insert or update or delete on public.topup_pricing
for each row execute function public.audit_row();

insert into public.topup_pricing (type, company_id, mode, markup_percent, markup_baht, round, cap_at_face)
values
  -- เติมเกม: เท่ากับของเดิม (ทุน + % จากค่าตั้ง game_topup.markup_percent)
  ('gtopup', '*', 'cost_plus',
   coalesce((select (value->>'markup_percent')::numeric from public.store_settings where key = 'game_topup'), 5),
   0, 'none', false),
  -- มือถือ/บัตร: ขายราคาหน้าบัตร ร้านได้ส่วนลด wePAY เป็นกำไร (แก้ได้ในหลังบ้าน)
  ('mtopup', '*', 'face_plus', 0, 0, 'none', true),
  ('cashcard', '*', 'face_plus', 0, 0, 'none', true)
on conflict do nothing;

-- ประวัติการเปลี่ยนราคา/เปิด-ปิดแพ็กเกจจากการซิงก์ (ดูที่หลังบ้าน /admin/game-topup)
create table public.price_sync_log (
  id bigint generated always as identity primary key,
  type text not null,
  company_id text not null,
  variant_code text,
  old_price_satang bigint,
  new_price_satang bigint,
  old_cost_satang bigint,
  new_cost_satang bigint,
  active boolean,
  reason text not null,
  created_at timestamptz not null default now()
);
create index price_sync_log_time_idx on public.price_sync_log (created_at desc);
alter table public.price_sync_log enable row level security;
grant select, insert on public.price_sync_log to service_role;
grant usage on sequence public.price_sync_log_id_seq to service_role;

-- ---------------------------------------------------------------------
-- settle_game_delivery: เพิ่ม p_secret_enc (รหัสบัตรที่เข้ารหัสแล้ว)
--   สำเร็จ + มีรหัสบัตร → เก็บเป็นแถว inventory ที่ส่งมอบแล้ว ในธุรกรรมเดียวกัน
--   (ลูกค้าดูผ่านระบบดูข้อมูลส่งมอบเดิม GET /order-items/:id/delivery · ไม่เก็บรหัสเป็นข้อความธรรมดา)
--   ข้อความแจ้งเตือนเปลี่ยนตามชนิดสินค้า: เติมเกม / เติมเงินมือถือ / บัตร — ส่วนอื่นเหมือนเดิม
-- ---------------------------------------------------------------------
drop function public.settle_game_delivery(uuid, uuid, text, text, text, integer);
create function public.settle_game_delivery(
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
  v_label := case v_kind when 'mobile' then 'เติมเงินมือถือ' when 'card' then 'ซื้อบัตร' else 'เติมเกม' end;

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

revoke execute on function public.settle_game_delivery(uuid, uuid, text, text, text, integer, text) from public, anon, authenticated;
grant execute on function public.settle_game_delivery(uuid, uuid, text, text, text, integer, text) to service_role;

-- ช่องทางขายใหม่ (ค่าเริ่มต้นปิด จนกว่าแอดมินเปิดที่ /admin/settings/channels)
update public.store_settings
   set value = value || '{"mobile": false, "cards": false}'::jsonb
 where key = 'channels' and not (value ? 'mobile');
