-- ร้านเปิดด้วยหน้าแรกเดิมจนกว่าผู้ดูแลจะเผยแพร่เทมเพลตใหม่
insert into public.store_settings (key, value, is_public)
values ('home_design', '{"template":"original"}'::jsonb, true)
on conflict (key) do nothing;
