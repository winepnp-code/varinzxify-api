-- ยกเลิกใบกำกับภาษีที่ออกแล้ว (หลังบ้าน /admin/tax-requests → ปุ่ม "ยกเลิกใบกำกับ")
--   ใบเดิมไม่ลบ (ตามหลักบัญชี) เก็บเลขที่เดิมไว้ + ทำเครื่องหมาย voided_at / ผู้ยกเลิก / เหตุผล
--   คำขอเปลี่ยนเป็นสถานะ voided → ลูกค้าขอใบใหม่จากรายการเติมเงินเดิมได้ (ได้เลขที่ใหม่)
--   เรียกจาก: modules/invoices/tax.service.ts → taxService.void

alter table public.tax_invoices
  add column voided_by uuid references public.profiles (id) on delete set null,
  add column void_reason text check (void_reason is null or char_length(void_reason) between 3 and 500);

-- 1 รายการเติมเงินมีใบที่ใช้งานได้ใบเดียว (ใบที่ยกเลิกแล้วไม่นับ → ออกใบใหม่ได้)
alter table public.tax_invoices drop constraint tax_invoices_topup_id_key;
create unique index tax_invoices_topup_active on public.tax_invoices (topup_id)
  where topup_id is not null and voided_at is null;

-- สถานะคำขอใหม่: voided (ใบกำกับถูกยกเลิก)
alter table public.tax_requests drop constraint tax_requests_status_check;
alter table public.tax_requests add constraint tax_requests_status_check
  check (status in ('pending', 'needs_changes', 'approved', 'generating', 'emailed', 'rejected', 'cancelled', 'voided'));
drop index public.tax_requests_topup_once;
create unique index tax_requests_topup_once on public.tax_requests (topup_id)
  where status not in ('rejected', 'cancelled', 'voided');

create function public.void_tax_invoice(p_request uuid, p_actor uuid, p_reason text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_req public.tax_requests%rowtype; v_no text;
begin
  if p_reason is null or char_length(btrim(p_reason)) < 3 then raise exception 'tax_void_reason_required'; end if;
  select * into v_req from public.tax_requests where id = p_request for update;
  if not found then raise exception 'tax_request_not_found'; end if;
  if v_req.status not in ('approved', 'generating', 'emailed') or v_req.invoice_id is null then
    raise exception 'tax_request_not_voidable';
  end if;
  update public.tax_invoices
     set voided_at = now(), voided_by = p_actor, void_reason = btrim(p_reason)
   where id = v_req.invoice_id and voided_at is null
  returning invoice_no into v_no;
  if v_no is null then raise exception 'tax_request_not_voidable'; end if;
  update public.tax_requests
     set status = 'voided', admin_note = btrim(p_reason), reviewed_by = p_actor, reviewed_at = now(), updated_at = now()
   where id = p_request;
  return v_no;
end;
$$;
revoke execute on function public.void_tax_invoice(uuid, uuid, text) from public, anon, authenticated;
