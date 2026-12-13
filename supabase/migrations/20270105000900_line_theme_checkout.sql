-- รหัสตัวเลขของสติกเกอร์และรหัส UUID ของธีมใช้แคตตาล็อกและธุรกรรมกระเป๋าเงินร่วมกัน
alter table public.line_sticker_catalog drop constraint line_sticker_catalog_product_code_check;
alter table public.line_sticker_catalog add constraint line_sticker_catalog_product_code_check
  check (product_code ~ '^[1-9][0-9]{0,11}$' or product_code ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
