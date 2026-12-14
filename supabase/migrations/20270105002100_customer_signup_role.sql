-- handle_new_user() ผูกบัญชีใหม่กับ customer ทุกครั้ง รวมถึง OAuth ครั้งแรก
-- ฐานจริงที่ลงเฉพาะ migrations ต้องสมัครได้โดยไม่ต้องโหลด seed.sql และข้อมูลร้านตัวอย่าง
insert into public.roles (code, name, rank)
values ('customer', 'Customer', 4)
on conflict (code) do nothing;
