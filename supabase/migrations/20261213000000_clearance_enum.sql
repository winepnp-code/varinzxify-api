-- Section ใหม่หน้าแรก: "ของพร้อมส่ง จัดเต็ม" (สินค้าค้างสต๊อกที่ระบบดันขึ้นแนะนำ)
-- แยกไฟล์เพราะค่า enum ใหม่ใช้ใน transaction เดียวกันไม่ได้ → ใช้จริงใน 20261213000100_clearance.sql
alter type public.home_section add value if not exists 'clearance';
