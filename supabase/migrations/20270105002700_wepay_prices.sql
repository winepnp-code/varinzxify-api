-- เลขราคาที่ระบบเคยตั้งไว้ ถ้าราคาที่ขายต่างกัน ผู้ดูแลได้แก้ราคาเองแล้ว
alter table public.product_variants add column if not exists wepay_synced_satang bigint;
update public.product_variants set wepay_synced_satang=sale_price_satang where provider_sku like 'wepay.%';
