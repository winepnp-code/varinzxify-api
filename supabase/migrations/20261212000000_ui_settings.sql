-- ตั้งค่า "หน้าตา & การเคลื่อนไหว" (key = ui)
-- ใช้โดย: หน้าเว็บ layout.tsx → UiProvider (ตัวโหลด, toast, แถบโหลดเปลี่ยนหน้า)
-- แก้ได้ที่หลังบ้าน /admin/settings/ui
insert into public.store_settings (key, value, is_public) values
  ('ui', '{
    "loader": "orbit",
    "toast_position": "top",
    "toast_duration": 4000,
    "motion": "full",
    "route_progress": true,
    "overlay_blur": true
  }', true)
on conflict (key) do nothing;
