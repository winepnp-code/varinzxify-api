-- พื้นที่เก็บข้อมูลของเว็บ (หน้า /admin/storage ← src/modules/admin/storage.service.ts)
--   ไฟล์ใน Storage แยกตามส่วน + ขนาดฐานข้อมูล + 10 ตารางที่ใหญ่สุด
--   ขนาดไฟล์อ่านจาก storage.objects.metadata->>'size' (Supabase จริงเก็บแบบนี้ · ฐานข้อมูลจำลองเติมให้เหมือนกัน)
--   เพดานพื้นที่ไม่อยู่ในฐานข้อมูล: ตั้งที่ env SITE_STORAGE_LIMIT_MB ฝั่งเซิร์ฟเวอร์ (ผู้เช่าเว็บแก้เองไม่ได้)

-- ส่วนของไฟล์: รูปสินค้า · โลโก้/แบนเนอร์ (โฟลเดอร์ branding/ banners/ ใน bucket product-images) · สลิป · อื่น ๆ ตามชื่อ bucket
create function public.storage_usage() returns jsonb
language sql stable security definer set search_path = '' as $$
  with f as (
    select
      case
        when o.bucket_id = 'product-images' and (o.name like 'branding/%' or o.name like 'banners/%') then 'branding'
        when o.bucket_id = 'product-images' then 'products'
        when o.bucket_id = 'payment-slips' then 'slips'
        else o.bucket_id
      end as part,
      coalesce((o.metadata ->> 'size')::bigint, 0) as bytes
    from storage.objects o
  ), t as (
    select c.relname::text as name, pg_total_relation_size(c.oid) as bytes
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
    order by 2 desc
    limit 10
  )
  select jsonb_build_object(
    'files', coalesce((
      select jsonb_agg(jsonb_build_object('part', part, 'count', cnt, 'bytes', bytes) order by bytes desc)
      from (select part, count(*)::int as cnt, sum(bytes)::bigint as bytes from f group by part) g
    ), '[]'::jsonb),
    'database_bytes', pg_database_size(current_database()),
    'tables', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'bytes', bytes)) from t), '[]'::jsonb)
  );
$$;

revoke execute on function public.storage_usage() from public, anon, authenticated;
grant execute on function public.storage_usage() to service_role;

-- Telegram: สวิตช์แจ้งพื้นที่ใกล้เต็ม (≥ 80%) เปิดไว้ก่อน (ใช้ queue_telegram('storage', …) จาก storage.service.ts)
update public.store_settings
  set value = jsonb_build_object('on_storage', true) || value
  where key = 'telegram';
