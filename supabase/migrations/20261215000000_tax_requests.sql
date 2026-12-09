-- =====================================================================
-- ระบบขอใบกำกับภาษี (แบบใหม่): ขอจาก "รายการเติมเงินด้วยสลิป" ยอด 1,000 บาทขึ้นไป → เจ้าของร้านอนุมัติ → ออกเลขที่
--
-- เดิม (init.sql: issue_tax_invoice) ลูกค้าออกใบเองทันทีต่อคำสั่งซื้อ → เจ้าของสั่งเปลี่ยน:
--   - นับจากสลิปเติมเงิน ไม่ใช่รายการสินค้า (เงินเข้าร้านตอนเติม)
--   - ห้ามออกฉบับจริงก่อนผู้มีสิทธิ์ (payments.manage) อนุมัติ
--   ใบเดิมที่ออกไปแล้วยังดู/ส่งซ้ำได้ (tax_invoices.order_id ยังอยู่) แต่ขอใหม่แบบต่อคำสั่งซื้อไม่ได้แล้ว
--
-- สถานะคำขอ (tax_requests.status):
--   pending        รอตรวจสอบ (ลูกค้าเพิ่งส่ง / แก้แล้วส่งใหม่)
--   needs_changes  ขอแก้ไขข้อมูล (แอดมินเขียนเหตุผลใน admin_note → ลูกค้าแก้แล้วกลับเป็น pending)
--   approved       อนุมัติแล้ว ออกเลขที่ใบกำกับแล้ว (invoice_id)
--   generating     กำลังสร้างเอกสาร (สงวนไว้ให้งานเบื้องหลังสร้าง PDF ในอนาคต)
--   emailed        ส่งอีเมลแล้ว
--   rejected       ปฏิเสธ (ไม่ออกเอกสาร)
--   cancelled      ลูกค้ายกเลิกเอง (ก่อนอนุมัติเท่านั้น)
--
-- ใช้โดย: varinzxify-api/src/modules/invoices/ (tax.service.ts, tax.controller.ts) — เอกสาร API อยู่ใน README.md ของโฟลเดอร์นั้น
-- =====================================================================

-- ข้อมูลภาษีที่ลูกค้าบันทึกไว้ใช้ครั้งถัดไป (หลายชุดได้ เช่น ส่วนตัว + บริษัท)
create table public.tax_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  buyer_type text not null check (buyer_type in ('person', 'company')),
  buyer_name text not null check (char_length(buyer_name) between 2 and 200),
  buyer_tax_id text not null check (buyer_tax_id ~ '^[0-9]{13}$'),
  branch_type text not null default 'head' check (branch_type in ('head', 'branch')),
  branch_no text check (branch_no is null or branch_no ~ '^[0-9]{5}$'),
  buyer_address text not null check (char_length(buyer_address) between 10 and 500),
  email text not null,
  phone text check (phone is null or phone ~ '^[0-9+]{9,15}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index tax_profiles_user_idx on public.tax_profiles (user_id, updated_at desc);

create table public.tax_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  topup_id uuid not null references public.wallet_topups (id),
  amount_satang bigint not null check (amount_satang > 0),
  buyer_type text not null check (buyer_type in ('person', 'company')),
  buyer_name text not null check (char_length(buyer_name) between 2 and 200),
  buyer_tax_id text not null check (buyer_tax_id ~ '^[0-9]{13}$'),
  branch_type text not null default 'head' check (branch_type in ('head', 'branch')),
  branch_no text check (branch_no is null or branch_no ~ '^[0-9]{5}$'),
  buyer_address text not null check (char_length(buyer_address) between 10 and 500),
  email text not null,
  phone text,
  note text check (note is null or char_length(note) <= 500),
  -- ชื่อรายการในใบกำกับ (รหัส 6 แบบ ดู ITEM_NAMES ใน modules/invoices/tax-items.ts) ระบบแนะนำ แอดมินยืนยัน/เปลี่ยนตอนอนุมัติ
  suggested_item text not null default 'digital_services',
  item text,
  status text not null default 'pending'
    check (status in ('pending', 'needs_changes', 'approved', 'generating', 'emailed', 'rejected', 'cancelled')),
  admin_note text check (admin_note is null or char_length(admin_note) <= 500),
  invoice_id uuid,
  reviewed_by uuid references public.profiles (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index tax_requests_user_idx on public.tax_requests (user_id, created_at desc);
create index tax_requests_status_idx on public.tax_requests (status, created_at);
-- 1 รายการเติมเงินขอได้ครั้งเดียว (ยกเว้นถูกปฏิเสธ/ยกเลิก จึงขอใหม่ได้)
create unique index tax_requests_topup_once on public.tax_requests (topup_id)
  where status not in ('rejected', 'cancelled');

-- ใบกำกับภาษีจากการเติมเงิน: order_id ว่างได้ (ใบเก่าแบบต่อคำสั่งซื้อยังมี order_id)
alter table public.tax_invoices alter column order_id drop not null;
alter table public.tax_invoices
  add column topup_id uuid unique references public.wallet_topups (id),
  add column request_id uuid unique references public.tax_requests (id),
  add column buyer_type text,
  add column buyer_phone text;
alter table public.tax_requests
  add constraint tax_requests_invoice_fk foreign key (invoice_id) references public.tax_invoices (id);

alter table public.tax_profiles enable row level security;
alter table public.tax_requests enable row level security;
create policy "own" on public.tax_profiles for select using (user_id = (select auth.uid()));
create policy "own" on public.tax_requests for select using (user_id = (select auth.uid()) or public.has_permission('payments.manage'));
create trigger tax_requests_audit after insert or update or delete on public.tax_requests for each row execute function public.audit_row();

-- ค่าตั้งใหม่ใน tax: ยอดเติมขั้นต่ำที่ขอใบกำกับได้ (เจ้าของกำหนด 1,000 บาท)
update public.store_settings
   set value = value || jsonb_build_object('min_topup_satang', 100000)
 where key = 'tax' and not (value ? 'min_topup_satang');

/*
 * แอดมินอนุมัติคำขอ → ออกเลขที่ใบกำกับ (เลขเรียงต่อเนื่องรายปีชุดเดียวกับใบเดิม)
 *   ตรวจซ้ำในฐานข้อมูล: สถานะต้องเป็น pending, สลิปเติมเงินอนุมัติแล้ว, ยอด ≥ ขั้นต่ำ, ร้านจด VAT
 *   ราคาเติมเงินรวม VAT แล้ว → แยก VAT ออก (เหมือน issue_tax_invoice เดิม)
 *   p_item_label = ชื่อรายการที่พิมพ์ในใบ (service แปลงจากรหัสให้)
 */
create function public.approve_tax_request(p_request uuid, p_actor uuid, p_item text, p_item_label text, p_note text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_req public.tax_requests%rowtype; v_topup public.wallet_topups%rowtype; v_tax jsonb;
  v_year integer; v_no integer; v_rate numeric; v_vat bigint; v_id uuid; v_branch text;
begin
  select * into v_req from public.tax_requests where id = p_request for update;
  if not found then raise exception 'tax_request_not_found'; end if;
  if v_req.status <> 'pending' then raise exception 'tax_request_not_pending'; end if;

  select * into v_topup from public.wallet_topups where id = v_req.topup_id;
  if not found or v_topup.status <> 'approved' or v_topup.user_id <> v_req.user_id then raise exception 'tax_topup_invalid'; end if;

  select value into v_tax from public.store_settings where key = 'tax';
  if v_tax is null or not coalesce((v_tax ->> 'vat_registered')::boolean, false) then raise exception 'invoice_disabled'; end if;
  if v_topup.amount_satang < coalesce((v_tax ->> 'min_topup_satang')::bigint, 100000) then raise exception 'tax_amount_too_low'; end if;

  v_rate := coalesce((v_tax ->> 'vat_rate')::numeric, 7);
  v_vat := round(v_topup.amount_satang * v_rate / (100 + v_rate));
  v_branch := case when v_req.branch_type = 'branch' then 'สาขาที่ ' || v_req.branch_no else 'สำนักงานใหญ่' end;

  v_year := extract(year from now() at time zone 'Asia/Bangkok')::integer;
  insert into public.invoice_sequences (year, last_no) values (v_year, 1)
  on conflict (year) do update set last_no = public.invoice_sequences.last_no + 1
  returning last_no into v_no;

  insert into public.tax_invoices (invoice_no, order_id, topup_id, request_id, user_id, buyer_type, buyer_name, buyer_tax_id,
                                   buyer_branch, buyer_address, buyer_phone, email, seller, lines,
                                   subtotal_satang, vat_rate, vat_satang, total_satang)
  values (coalesce(v_tax ->> 'prefix', 'INV') || v_year::text || '-' || lpad(v_no::text, 6, '0'), null, v_topup.id, v_req.id,
          v_req.user_id, v_req.buyer_type, v_req.buyer_name, v_req.buyer_tax_id, v_branch, v_req.buyer_address, v_req.phone,
          v_req.email, v_tax - 'vat_registered' - 'request_days' - 'prefix' - 'min_topup_satang',
          jsonb_build_array(jsonb_build_object('name', p_item_label, 'quantity', 1, 'unit_price_satang', v_topup.amount_satang)),
          v_topup.amount_satang - v_vat, v_rate, v_vat, v_topup.amount_satang)
  returning id into v_id;

  update public.tax_requests
     set status = 'approved', item = p_item, invoice_id = v_id, reviewed_by = p_actor, reviewed_at = now(),
         admin_note = p_note, updated_at = now()
   where id = p_request;
  return v_id;
end;
$$;

revoke execute on function public.approve_tax_request(uuid, uuid, text, text, text) from public, anon, authenticated;
-- ปิดทางออกใบแบบเดิม (ต่อคำสั่งซื้อ ไม่ผ่านอนุมัติ) — เจ้าของสั่งเปลี่ยนเป็นแบบขอจากการเติมเงิน
revoke execute on function public.issue_tax_invoice(uuid, uuid, text, text, text, text, text) from public, anon, authenticated, service_role;

-- ชื่อรายการในใบกำกับของแต่ละหมวดสินค้า (ใช้แนะนำตอนลูกค้าขอใบจากการเติมเงิน)
--   ว่าง = เดาจากชนิดสินค้า: game → game_topup, app → digital_subscription, อื่นๆ → digital_services
--   แอดมินตั้งได้ที่ /admin/r/categories · รายชื่อรหัส: modules/invoices/tax-items.ts
alter table public.categories add column invoice_item text
  check (invoice_item is null or invoice_item in
    ('entertainment', 'digital_subscription', 'game_topup', 'software_subscription', 'gift_card', 'digital_services'));
