-- =====================================================================
-- ช่องทางขาย / โหมดหน้าเว็บ (store_settings key "channels")
--
-- แอดมินเลือกได้ว่าหน้าเว็บแสดงโหมดไหน: ร้านค้า / เติมเงิน / เติมเกม / ขายฟอนต์
-- และให้โหมดไหนเป็นหน้าแรก (home)
--   API อ่าน  ← src/modules/channels/channel.service.ts (GET /api/v1/channels)
--   หน้าเว็บ  ← varinzxify-client/src/lib/channels.ts (เมนู, หน้าแรก, ปิดหน้า = 404)
--   ตั้งค่า   ← หลังบ้าน /admin/settings/channels
-- ขายฟอนต์เริ่มต้น = ปิด (ยังไม่มีสินค้าฟอนต์) แอดมินเปิดเองเมื่อพร้อม
-- =====================================================================
insert into public.store_settings (key, value, is_public) values
  ('channels', '{
    "home": "shop",
    "shop": true,
    "topup": true,
    "games": true,
    "fonts": false
  }'::jsonb, true)
on conflict (key) do nothing;
