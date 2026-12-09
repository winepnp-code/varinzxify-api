-- Section ใหม่: แถบวิ่งความเคลื่อนไหวใต้ header, ตัวเลขสถิติร้าน, ไทม์ไลน์ร้าน (แยกไฟล์: ค่า enum ใหม่ใช้ใน transaction เดียวกันไม่ได้)
alter type public.home_section add value if not exists 'live_ticker';
alter type public.home_section add value if not exists 'shop_stats';
alter type public.home_section add value if not exists 'activity_timeline';
