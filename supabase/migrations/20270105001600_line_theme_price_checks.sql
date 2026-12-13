alter table public.line_sticker_price_checks
  drop constraint line_sticker_price_checks_product_code_check,
  add constraint line_sticker_price_checks_product_code_check check (
    product_code ~ '^[1-9][0-9]{0,11}$'
    or product_code ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  );
