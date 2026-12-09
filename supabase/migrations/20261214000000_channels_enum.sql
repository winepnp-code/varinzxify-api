-- ช่องทางขาย "ขายฟอนต์": ชนิดสินค้าใหม่ 'font' (แยกไฟล์ เพราะค่า enum ใหม่ใช้ใน transaction เดียวกันไม่ได้)
-- ใช้คู่กับ src/modules/channels/channel.registry.ts (PRODUCT_KINDS)
alter type public.product_kind add value if not exists 'font';
