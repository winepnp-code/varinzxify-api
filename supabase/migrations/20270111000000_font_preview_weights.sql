-- =====================================================================
-- ไฟล์ตัวอย่างฟอนต์แยกน้ำหนัก (บาง / ปกติ / หนา) สำหรับกล่อง "ทดลองพิมพ์" หน้าฟอนต์
--   ปกติ = preview_path เดิม · บาง/หนา = ช่องใหม่ (ไม่อัป = หน้าร้านไม่แสดงปุ่มนั้น)
--   แอดมินอัปที่หน้าแก้สินค้า (font-setup.tsx) → API fonts/font.admin.ts attach() ย่อเป็น .woff2 ให้เหมือนกัน
-- =====================================================================
alter table public.font_details
  add column if not exists preview_thin_path text
    check (preview_thin_path is null or preview_thin_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(ttf|otf|woff|woff2)$'),
  add column if not exists preview_bold_path text
    check (preview_bold_path is null or preview_bold_path ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(ttf|otf|woff|woff2)$');
