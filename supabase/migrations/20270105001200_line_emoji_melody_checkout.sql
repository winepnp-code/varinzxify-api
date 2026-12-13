-- ใช้คำนำหน้าแยกรหัสเพลงจากรหัสสติกเกอร์ซึ่งเป็นตัวเลขเหมือนกัน
alter table public.line_sticker_catalog drop constraint line_sticker_catalog_product_code_check;
alter table public.line_sticker_catalog add constraint line_sticker_catalog_product_code_check
  check (product_code ~ '^[1-9][0-9]{0,11}$'
    or product_code ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    or product_code ~ '^emoji-[0-9a-f]{24}$'
    or product_code ~ '^melody-[1-9][0-9]{0,11}$');
