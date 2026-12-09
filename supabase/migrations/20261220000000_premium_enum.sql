-- สถานะใหม่ของหน่วยสต๊อก (ระบบแอปพรีเมียม — modules/premium/README.md)
--   draft   = ร่าง (กรอกข้อมูลไม่ครบ ยังไม่ขาย)
--   paused  = พักขาย (แอดมินพักทั้งชุด)
--   expired = หมดอายุ (เลยวันหมดอายุของชุด)
--   review  = รอตรวจสอบ (เคยส่งแล้วถูกคืน/เปลี่ยนสิทธิ์ ห้ามกลับมาพร้อมขายเอง)
-- ค่าใหม่ใน enum ต้องแยกไฟล์ (ใช้ใน transaction เดียวกับที่เพิ่มไม่ได้)
alter type public.inventory_status add value if not exists 'draft';
alter type public.inventory_status add value if not exists 'paused';
alter type public.inventory_status add value if not exists 'expired';
alter type public.inventory_status add value if not exists 'review';
