-- กล่องเพลงแบบเครื่องดนตรี (key = music): แหล่งเพลงไฟล์เสียงโดยตรง (MP3/OGG) + เครื่องดนตรี 6 แบบ + เลือกหน้าที่แสดง
-- ใช้โดย: หน้าเว็บ components/music/ (MusicDock → InstrumentDock) · หลังบ้าน /admin/settings/music
-- ร้านเดิมยังเป็นแหล่ง youtube (หน้าตาเดิมไม่เปลี่ยน) · ช่องที่มีอยู่แล้วไม่ถูกทับ (|| value ไว้ท้าย)
update public.store_settings
set value = jsonb_build_object(
    'source', 'youtube',
    'audio_url', null,
    'audio_title', '',
    'instrument', 'gramophone',
    'floating_notes', true,
    'tint', 'theme',
    'pages', 'all'
  ) || value
where key = 'music';
