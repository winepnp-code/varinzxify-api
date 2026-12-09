-- ชนิดสินค้าใหม่สำหรับช่องทางขายใหม่ (แยกไฟล์: ค่า enum ใหม่ใช้ใน transaction เดียวกันไม่ได้)
--   mobile = เติมเงินมือถือ/แพ็กเสริม (wePAY mtopup) → หน้า /mobile
--   card   = บัตรเงินสด/บัตรเกม (wePAY cashcard) → หน้า /cards
-- ทะเบียน: src/modules/channels/channel.registry.ts (PRODUCT_KINDS)
alter type public.product_kind add value if not exists 'mobile';
alter type public.product_kind add value if not exists 'card';
