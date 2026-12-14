alter table public.product_variants add column claim_replacement_limit integer
  check (claim_replacement_limit between 1 and 10);

insert into public.form_templates (id, name, fields) values
  ('b8a44000-0000-4000-8000-000000000001', 'Netflix จอนอก / ธรรมดา 30 วัน', '[
    {"key":"account_email","kind":"email","label":"อีเมลบัญชี","required":true,"audience":"stock","deliver":true},
    {"key":"password","kind":"password","label":"รหัสผ่าน","required":true,"audience":"stock","deliver":true},
    {"key":"slot","kind":"slot","label":"จอที่","required":true,"audience":"stock","deliver":true},
    {"key":"pin","kind":"pin","label":"PIN","audience":"stock","deliver":true,"per_slot":true},
    {"key":"expires_at","kind":"expires_at","label":"หมดอายุ","required":true,"audience":"stock","deliver":true}
  ]'),
  ('b8a44000-0000-4000-8000-000000000002', 'GagaOOLala 30 วัน', '[
    {"key":"account_email","kind":"email","label":"อีเมลบัญชี","required":true,"audience":"stock","deliver":true},
    {"key":"password","kind":"password","label":"รหัสผ่าน","required":true,"audience":"stock","deliver":true},
    {"key":"expires_at","kind":"expires_at","label":"หมดอายุ","required":true,"audience":"stock","deliver":true}
  ]'),
  ('b8a44000-0000-4000-8000-000000000003', 'YouTube Premium เมลลูกค้า', '[
    {"key":"buyer_email","kind":"email","label":"Gmail ที่จะรับสิทธิ์","required":true,"audience":"buyer","deliver":false},
    {"key":"invite_link","kind":"invite_link","label":"ลิงก์เชิญ","required":true,"audience":"stock","deliver":true},
    {"key":"expires_at","kind":"expires_at","label":"หมดอายุสิทธิ์ Premium","required":true,"audience":"stock","deliver":true},
    {"key":"link_expires_at","kind":"link_expires_at","label":"หมดอายุลิงก์เชิญ","audience":"stock","deliver":true}
  ]')
on conflict (id) do nothing;

insert into public.rule_sets (id, title, body, phase) values
  ('b8a44100-0000-4000-8000-000000000001', 'Netflix · จอนอก 30 วัน',
   'ใช้เฉพาะจอที่ได้รับบนหนึ่งอุปกรณ์ ปรับชื่อโปรไฟล์และ PIN ของจอตัวเองได้ กรุณาเว้นการใช้งานผ่านทีวีและจอของผู้อื่น เก็บข้อมูลบัญชีเป็นส่วนตัว งดเพิ่มจอหรือแก้ข้อมูลบัญชีและรหัสผ่าน ใช้งานได้ถึงวันหมดอายุที่ระบุ กรณีบัญชีถูกปิด แพ็กเกจนี้ไม่รับเคลม', 'both'),
  ('b8a44100-0000-4000-8000-000000000002', 'GagaOOLala · จอหาร 30 วัน',
   'แพ็กเกจจอหารอาจมีประวัติการรับชมร่วมกัน รับชมได้ทีละหนึ่งอุปกรณ์ หากจอชนให้รอสักครู่ เก็บข้อมูลบัญชีเป็นส่วนตัว และใช้ข้อมูลเข้าสู่ระบบตามที่ได้รับ แพ็กเกจนี้ไม่รับประกันและไม่รับเคลม', 'both'),
  ('b8a44100-0000-4000-8000-000000000003', 'YouTube Premium · รับลิงก์เชิญ',
   'เปิดลิงก์เชิญ เลือก Gmail ที่แจ้งกับร้าน แล้วกดเข้าร่วมกลุ่มครอบครัว ตรวจว่า Premium เปิดใช้งานใน YouTube กรุณารับคำเชิญภายใน 24 ชั่วโมงหลังได้รับลิงก์ หรือก่อนเวลาหมดอายุลิงก์หากถึงก่อน ถ้าเข้าร่วมไม่ได้ให้ส่งภาพหน้าจอแจ้งร้าน', 'both'),
  ('b8a44100-0000-4000-8000-000000000004', 'YouTube Premium · เงื่อนไขเคลม',
   'แจ้งปัญหาภายในระยะประกันของแพ็กเกจ รับชิ้นทดแทนได้หนึ่งครั้งเมื่อร้านอนุมัติเคลม อาจต้องใช้ Gmail ที่มีสิทธิ์เข้าร่วมกลุ่ม ใช้ลิงก์ด้วยบัญชีที่แจ้งไว้ เก็บลิงก์เป็นส่วนตัวและอยู่ในกลุ่มตลอดระยะใช้งาน หากแจ้ง Gmail ผิดให้ติดต่อร้าน', 'both')
on conflict (id) do nothing;

-- นำกฎออกจากค่าเริ่มต้นของแพ็กเกจในธุรกรรมเดียวกับการลบ
create function public.detach_premium_rule() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.product_variants set rule_set_ids = array_remove(rule_set_ids, old.id)
   where rule_set_ids @> array[old.id];
  return old;
end;
$$;
create trigger detach_premium_rule before delete on public.rule_sets
for each row execute function public.detach_premium_rule();

-- นับเฉพาะชิ้นที่ส่งทดแทนแล้วในสายสิทธิ์เดียวกัน โดยยึดโควตาที่เก็บตอนซื้อ
create function public.check_premium_claim_limit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare allowed integer; used integer;
begin
  select (snapshot ->> 'claim_replacement_limit')::integer into allowed
    from public.order_items where id = new.order_item_id;
  if allowed is null then return new; end if;
  with recursive history(unit_id) as (
    select new.unit_id
    union
    select c.unit_id from public.premium_claims c join history h on c.replacement_unit_id = h.unit_id
     where c.order_item_id = new.order_item_id and c.status = 'replaced'
  )
  select count(*) - 1 into used from history;
  if used >= allowed then raise exception 'claim_limit'; end if;
  return new;
end;
$$;
create trigger check_premium_claim_limit before insert on public.premium_claims
for each row execute function public.check_premium_claim_limit();
