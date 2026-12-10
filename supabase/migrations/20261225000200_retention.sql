-- ลบสลิปและประวัติเก่าอัตโนมัติ (งาน cron `cleanup` วันละครั้ง ← src/modules/admin/retention.service.ts)
--   ค่าตั้ง key `retention` (หลังบ้าน → ตั้งค่าระบบ) : เปิด/ปิด + จำนวนวันที่เก็บ
--   สลิป: ลบเฉพาะ "ไฟล์รูป" ใน bucket payment-slips · แถวข้อมูลการชำระเงินเก็บไว้ครบ (file_deleted_at = ลบไฟล์เมื่อไร)
--   ไม่ลบเด็ดขาด: คำสั่งซื้อ การชำระเงิน กระเป๋าเงิน ใบกำกับภาษี สต๊อก (เป็นหลักฐานทางบัญชี)

alter table public.payment_slips add column if not exists file_deleted_at timestamptz;
alter table public.wallet_topups add column if not exists file_deleted_at timestamptz;

insert into public.store_settings (key, value, is_public) values
  ('retention', '{"enabled": true, "slip_days": 180, "audit_days": 365, "log_days": 90}'::jsonb, false)
on conflict (key) do nothing;

-- สลิปที่ถึงเวลาลบไฟล์: ตรวจแล้ว (ไม่ใช่รอตรวจ) + เก่ากว่า p_days วัน + ยังไม่ลบ
-- สลิปเติมเงินที่มีคำขอใบกำกับภาษี (ที่ยังไม่ถูกปฏิเสธ/ยกเลิก) เก็บไว้เป็นหลักฐานประกอบใบกำกับ ไม่ลบ
create function public.retention_slips(p_days integer, p_limit integer)
returns table (kind text, id uuid, path text)
language sql stable security definer set search_path = '' as $$
  select * from (
    select 'payment'::text, s.id, s.storage_path
    from public.payment_slips s
    where s.status <> 'pending' and s.file_deleted_at is null
      and s.created_at < now() - make_interval(days => greatest(p_days, 30))
    union all
    select 'topup'::text, w.id, w.storage_path
    from public.wallet_topups w
    where w.status <> 'pending' and w.file_deleted_at is null
      and w.created_at < now() - make_interval(days => greatest(p_days, 30))
      and not exists (
        select 1 from public.tax_requests t
        where t.topup_id = w.id and t.status not in ('rejected', 'cancelled')
      )
  ) x
  limit greatest(least(p_limit, 1000), 0);
$$;

-- ลบประวัติเก่า (p_dry_run = นับอย่างเดียว ใช้แสดงตัวอย่างในหน้าพื้นที่เก็บข้อมูล) คืนจำนวนต่อตาราง
--   audit_logs        ประวัติการดำเนินการของทีมงาน     > p_audit_days
--   outbox            คิวงานที่เสร็จ/ล้มเหลวแล้ว          > p_log_days
--   notifications     แจ้งเตือนที่ลูกค้าอ่านแล้ว            > p_log_days
--   mail_code_lookups ประวัติค้นรหัสยืนยันจากอีเมล       > p_log_days
--   price_sync_log    ประวัติดึงราคา wePAY              > p_log_days
--   slips             จำนวนสลิปที่ถึงเวลาลบไฟล์ (นับอย่างเดียว ไฟล์ลบผ่าน Storage API ที่ retention.service.ts)
create function public.retention_logs(p_audit_days integer, p_log_days integer, p_slip_days integer, p_dry_run boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  a timestamptz := now() - make_interval(days => greatest(p_audit_days, 90));
  l timestamptz := now() - make_interval(days => greatest(p_log_days, 7));
  r jsonb;
  n integer;
begin
  r := jsonb_build_object('slips', (select count(*) from public.retention_slips(p_slip_days, 1000)));
  if p_dry_run then
    return r || jsonb_build_object(
      'audit_logs', (select count(*) from public.audit_logs where created_at < a),
      'outbox', (select count(*) from public.outbox where status in ('done', 'failed') and created_at < l),
      'notifications', (select count(*) from public.notifications where read_at is not null and created_at < l),
      'mail_code_lookups', (select count(*) from public.mail_code_lookups where created_at < l),
      'price_sync_log', (select count(*) from public.price_sync_log where created_at < l)
    );
  end if;
  delete from public.audit_logs where created_at < a;
  get diagnostics n = row_count; r := r || jsonb_build_object('audit_logs', n);
  delete from public.outbox where status in ('done', 'failed') and created_at < l;
  get diagnostics n = row_count; r := r || jsonb_build_object('outbox', n);
  delete from public.notifications where read_at is not null and created_at < l;
  get diagnostics n = row_count; r := r || jsonb_build_object('notifications', n);
  delete from public.mail_code_lookups where created_at < l;
  get diagnostics n = row_count; r := r || jsonb_build_object('mail_code_lookups', n);
  delete from public.price_sync_log where created_at < l;
  get diagnostics n = row_count; r := r || jsonb_build_object('price_sync_log', n);
  return r;
end;
$$;

revoke execute on function public.retention_slips(integer, integer) from public, anon, authenticated;
revoke execute on function public.retention_logs(integer, integer, integer, boolean) from public, anon, authenticated;
grant execute on function public.retention_slips(integer, integer) to service_role;
grant execute on function public.retention_logs(integer, integer, integer, boolean) to service_role;
