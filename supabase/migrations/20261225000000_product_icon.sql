-- ไอคอน/โลโก้แอปของสินค้า (ชื่อไอคอนเดียวกับ categories.icon เช่น brand:netflix หรือ tv)
-- หน้าเว็บแสดง: รูปที่อัปโหลด → ไอคอนนี้ → ไอคอนหมวด → ไอคอนทั่วไป (varinzxify-client/src/components/ui/product-logo.tsx)
alter table public.products
  add column if not exists icon text
  check (icon is null or icon ~ '^(brand:)?[a-z0-9-]{1,32}$');
