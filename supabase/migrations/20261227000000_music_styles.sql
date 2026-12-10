-- กล่องเพลงหลายแบบ (key = music): เพิ่มแบบกล่อง รูปปก สีตัวโน้ต/แผ่นเสียง และเปิด-ปิดเล่นเอง
-- ใช้โดย: หน้าเว็บ components/music/ (MusicDock + skins) · หลังบ้าน /admin/settings/music
-- ร้านที่ใส่เพลงไว้แล้ว → แบบ "card" (หน้าตาเดิมไม่เปลี่ยน) · ร้านที่ยังไม่มีเพลง → แบบ "vinyl" (ค่าเริ่มต้นใหม่)
-- ช่องที่มีอยู่แล้วไม่ถูกทับ (|| value ไว้ท้าย)
update public.store_settings
set value = jsonb_build_object(
    'style', case when jsonb_array_length(coalesce(value -> 'playlist', '[]'::jsonb)) > 0 then 'card' else 'vinyl' end,
    'autoplay', true,
    'cover_path', null,
    'cover_url', null,
    'note_color', 'theme',
    'disc_color', 'theme'
  ) || value
where key = 'music';
