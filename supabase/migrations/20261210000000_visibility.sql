-- แอดมินคุมการแสดงผลหน้าเว็บ: ระบบเปิด/ปิดได้ทั้งหมด, โหมดปิดปรับปรุง/ปิดรับออเดอร์, ตอบกลับและปักหมุดรีวิว

-- รีวิว: ร้านตอบกลับ + ปักหมุดให้แสดงก่อน
alter table public.reviews
  add column if not exists reply text check (char_length(reply) <= 1000),
  add column if not exists replied_at timestamptz,
  add column if not exists pinned boolean not null default false;
create index if not exists reviews_pinned_idx on public.reviews (pinned desc, created_at desc) where status = 'published';

-- ระบบใหม่ที่เปิด/ปิดได้ (ค่าเดิมของร้านคงไว้ ค่าที่ยังไม่มีเปิดไว้ก่อน)
update public.store_settings
set value = '{
  "reviews": true, "rewards": true, "membership": true, "referrals": true, "coupons": true, "flash_sale": true,
  "wallet": true, "promotions": true, "support": true, "faq": true, "order_lookup": true, "favorites": true
}'::jsonb || value
where key = 'features';

-- ปิดปรับปรุงร้าน / ปิดรับออเดอร์ชั่วคราว (ทีมงานยังเข้าได้ตามปกติ)
insert into public.store_settings (key, value, is_public) values
  ('maintenance', '{
    "enabled": false,
    "message": "ร้านปิดปรับปรุงชั่วคราว ขออภัยในความไม่สะดวก",
    "orders_paused": false,
    "orders_message": "งดรับออเดอร์ชั่วคราว ดูสินค้าได้ตามปกติ"
  }'::jsonb, true)
on conflict (key) do nothing;
