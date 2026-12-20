-- =====================================================================
-- "ใช้งานได้กับ" ของฟอนต์: แอดมินติ๊กเลือกแอปได้หลายตัว (หลังบ้าน font-setup.tsx) + พิมพ์แอปอื่นเพิ่มเอง
-- ยังเก็บเป็นข้อความคั่นด้วย , เหมือนเดิม (ข้อมูลเก่าใช้ต่อได้) · ขยายความยาวจาก 200 → 600 ตัวอักษร
-- ← API fonts/font.admin.ts (detailsSchema.compatible_apps)
-- =====================================================================
alter table public.font_details drop constraint if exists font_details_compatible_apps_check;
alter table public.font_details
  add constraint font_details_compatible_apps_check check (char_length(compatible_apps) <= 600);
