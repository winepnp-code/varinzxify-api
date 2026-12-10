-- กล่องเพลงประจำร้าน (key = music) เปิดเผยหน้าร้าน
-- ใช้โดย: หน้าเว็บ (main)/layout.tsx → components/layout/music-box.tsx
-- แก้ได้ที่หลังบ้าน /admin/settings/music (เริ่มต้นปิดไว้ จนกว่าแอดมินจะใส่เพลง)
insert into public.store_settings (key, value, is_public) values
  ('music', '{
    "enabled": false,
    "position": "bottom-left",
    "default_volume": 25,
    "loop": true,
    "shuffle": false,
    "playlist": [],
    "festive": []
  }', true)
on conflict (key) do nothing;
