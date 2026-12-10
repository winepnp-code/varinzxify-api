-- กล่องเพลง v4 (key = music): แหล่งเพลง "melody" (เมโลดี้ในตัว) + เลือกทำนอง + แบบแผงเพลง
-- ใช้โดย: หน้าเว็บ components/music/ (InstrumentDock, panels/, melodies.ts) · หลังบ้าน /admin/settings/music
-- ช่องที่มีอยู่แล้วไม่ถูกทับ (|| value ไว้ท้าย) · แหล่งเพลงเดิมของร้านไม่เปลี่ยน
update public.store_settings
set value = jsonb_build_object(
    'melody', 'auto',
    'panel', 'minimal'
  ) || value
where key = 'music';
