-- หน้าแรกเริ่มต้นเป็นเทมเพลต "ร้านแน่น" (market) โชว์สินค้าได้มาก
-- เปลี่ยนเฉพาะร้านที่ยังใช้หน้าแรกเดิม (original) ไม่ทับเทมเพลตที่ผู้ดูแลเลือกไว้แล้ว
-- แก้ต่อได้ที่ /admin/settings/home_design (varinzxify-client/src/components/features/admin/home-design-editor.tsx)
insert into public.store_settings (key, value, is_public)
values ('home_design', '{"template":"market"}'::jsonb, true)
on conflict (key) do update
  set value = excluded.value
  where public.store_settings.value = '{"template":"original"}'::jsonb;
