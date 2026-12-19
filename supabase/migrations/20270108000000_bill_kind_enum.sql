-- ชนิดสินค้าใหม่: bill = จ่ายบิล (wePAY billpay) → หน้า /bills
-- แยกไฟล์: ค่า enum ใหม่ใช้ใน transaction เดียวกันไม่ได้ · ทะเบียน: src/modules/channels/channel.registry.ts (PRODUCT_KINDS)
alter type public.product_kind add value if not exists 'bill';
