-- ตรวจสุขภาพระบบ (src/modules/admin/system-monitor.ts · งาน cron monitor ทุก 5 นาที)
-- Telegram: สวิตช์แจ้งเมื่อระบบมีปัญหา/กลับมาปกติ เปิดไว้ก่อน (ค่าตั้งเดิมของร้านทับค่านี้ได้)
update public.store_settings
  set value = jsonb_build_object('on_system', true) || value
  where key = 'telegram';
