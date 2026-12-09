-- ช่องทางชำระด้วยยอดเงินในกระเป๋า (แยกไฟล์: ค่า enum ใหม่ใช้ใน transaction เดียวกับที่เพิ่มไม่ได้)
alter type public.payment_method add value if not exists 'wallet';
