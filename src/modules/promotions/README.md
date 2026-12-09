# promotions (งานรอบถัดไป)

ตาราง `promotions`, `promotion_items` พร้อมแล้ว (general / flash_sale / bundle)
ไฟล์ที่ต้องเพิ่มตามมาตรฐาน: promotion.controller / service / repository / validation / types / permissions / test

- Flash sale: ราคาโปรคำนวณใน `place_order` (ต่อจากส่วนลด VIP) เมื่อ now() อยู่ในช่วงเวลา
- Bundle: ราคารวมจาก `bundle_price_satang`
