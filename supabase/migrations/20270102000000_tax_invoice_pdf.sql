-- ใบกำกับภาษีระยะ 2: สร้างไฟล์ PDF จริงฝั่งเซิร์ฟเวอร์ + แนบอีเมล (docs/ROADMAP.md หัวข้อ 2)
--   ไฟล์เก็บใน bucket ส่วนตัว tax-invoices/<user_id>/<invoice_no>.pdf (เปิดได้ผ่าน signed URL ที่ API ออกให้เท่านั้น)
--   งานเบื้องหลัง: jobs 'tax-invoice-pdf' (src/jobs/index.ts) → modules/invoices/tax-document.ts
--   สถานะคำขอ: approved → generating (ล็อกกันทำซ้ำ) → emailed · ล้มเหลวกลับเป็น approved + นับครั้ง (ครบ 3 ครั้งหยุดลอง แจ้งแอดมิน)

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('tax-invoices', 'tax-invoices', false, 2097152, array['application/pdf'])
on conflict (id) do nothing;

alter table public.tax_invoices
  -- ที่อยู่ไฟล์ใน bucket tax-invoices (ว่าง = ยังไม่ได้สร้าง)
  add column pdf_path text,
  -- จำนวนครั้งที่สร้าง/ส่งไม่สำเร็จติดกัน (ครบ 3 = หยุดลองอัตโนมัติ · กดส่งซ้ำจากหลังบ้านแล้วนับใหม่)
  add column pdf_attempts integer not null default 0,
  -- ข้อความผิดพลาดล่าสุด (ไว้ให้แอดมินดู ไม่มีข้อมูลลูกค้า)
  add column pdf_error text check (pdf_error is null or char_length(pdf_error) <= 500);
