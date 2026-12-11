# ใบกำกับภาษี (invoices)

> สำหรับเจ้าของร้านและ AI · แผนระยะต่อไปอยู่ที่ `docs/ROADMAP.md` หัวข้อ 2

## กติกา
- ลูกค้าขอได้จาก **การเติมเงินด้วยสลิปที่อนุมัติแล้ว ยอด ≥ `tax.min_topup_satang` (ค่าเริ่มต้น 1,000 บาท)** ภายใน `tax.request_days` วัน
- 1 รายการเติมเงินขอได้ 1 ครั้ง (ถ้าถูกปฏิเสธหรือยกเลิกขอใหม่ได้)
- ส่งข้อมูลครบแล้วระบบออกเลขที่ให้อัตโนมัติ (`issue_tax_request()` ตรวจยอด, VAT และข้อมูลผู้ขายซ้ำในฐานข้อมูล)
- ชื่อรายการในใบ 6 แบบอยู่ใน `tax-items.ts` ระบบแนะนำจากสินค้าที่ใช้ยอดเติมซื้อ
- ต้องเปิด VAT และตั้งชื่อ/ที่อยู่/เลขประจำตัวผู้เสียภาษีผู้ขายให้ถูกต้องก่อนออกใบจริง
- ใบแบบเดิม (ต่อคำสั่งซื้อ ออกทันที) ปิดแล้ว ใบที่เคยออกไปยังอยู่ใน `tax_invoices`
- ใบเสร็จรับเงิน PDF ใช้ได้กับคำสั่งซื้อและรายการเติมเงินที่ชำระแล้ว แยกจากใบกำกับภาษีเต็มรูปแบบ

## ไฟล์
| ไฟล์ | หน้าที่ |
| --- | --- |
| `invoice.controller.ts` | เส้นทาง API ทั้งหมด |
| `tax.service.ts` | ตรรกะขอ/ออกใบกำกับอัตโนมัติ/ดาวน์โหลด/ส่งอีเมล และดูแลคำขอเก่า |
| `receipt.service.ts` | ใบเสร็จ PDF จากคำสั่งซื้อและรายการเติมเงิน พร้อมลิงก์ดาวน์โหลด/ส่งอีเมล |
| `receipt-pdf.ts` | สร้างใบเสร็จรับเงิน PDF (ไม่ใช่ใบกำกับภาษี) |
| `tax-items.ts` | ชื่อรายการในใบ 6 แบบ + การเดาจากหมวด/ชนิดสินค้า |
| `tax-pdf.ts` | วาดไฟล์ PDF A4 (ฟอนต์ Sarabun ใน `assets/fonts/`) + จำนวนเงินเป็นตัวอักษร `bahtText` |
| `tax-document.ts` | สร้าง PDF ใน bucket `tax-invoices` · งานลองสร้างซ้ำ · ส่งอีเมลตามคำขอ · signed URL |
| `invoice.repository.ts` | อ่านใบกำกับ + บันทึกเวลาส่งอีเมล |
| `../../shared/validators/forms.ts` | `taxRequestInput`, `taxProfileInput` (ชุดเดียวกับฟอร์มหน้าเว็บ) |
| `supabase/migrations/20261215000000_tax_requests.sql` | ตาราง `tax_requests`, `tax_profiles`, ฟังก์ชัน `approve_tax_request` |

## API (ใต้ `/api/v1`)
| เมธอด | เส้นทาง | สิทธิ์ | หมายเหตุ |
| --- | --- | --- | --- |
| GET | `/tax/eligible` | ลูกค้า | `{ enabled, min_topup_satang, request_days, topups: [{ id, amount_satang, created_at, request_status }] }` |
| GET | `/tax/requests` | ลูกค้า | คำขอของฉัน + `invoice_no` |
| POST | `/tax/requests` | ลูกค้า | body ตาม `taxRequestInput` · ยอดต่ำกว่าขั้นต่ำ 422 · ขอซ้ำ 409 · ของคนอื่น 404 |
| PATCH | `/tax/requests/:id` | ลูกค้า | แก้เมื่อ `pending`/`needs_changes` → กลับเป็น `pending` |
| POST | `/tax/requests/:id/cancel` | ลูกค้า | ก่อนอนุมัติเท่านั้น |
| GET | `/tax/profiles` · POST `/tax/profiles` · DELETE `/tax/profiles/:id` | ลูกค้า | ข้อมูลภาษีที่บันทึก (สูงสุด 10) |
| GET | `/tax/invoices/:id` | เจ้าของ / `payments.manage` | เอกสารสำหรับแสดง/พิมพ์ |
| GET | `/tax/invoices/:id/pdf` | เจ้าของ / `payments.manage` | `{ url, filename, expires_in: 300 }` ลิงก์ดาวน์โหลด PDF ต้นฉบับ 5 นาที (ยังไม่มีไฟล์ = สร้างให้) · ใบที่ยกเลิก 404 |
| POST | `/tax/invoices/:id/email` | เจ้าของ / `payments.manage` | ส่ง PDF ไปยังอีเมลที่ลูกค้าระบุไว้เมื่อยื่นคำขอ |
| GET | `/admin/tax/requests?status=` | `payments.manage` | `{ items, item_names }` |
| POST | `/admin/tax/requests/:id/review` | `payments.manage` | `{ decision: 'approve'\|'changes'\|'reject', item?, note? }` (ขอแก้/ปฏิเสธต้องมี note) |
| POST | `/admin/tax/requests/:id/resend` | `payments.manage` | สร้าง PDF + ส่งอีเมลแนบไฟล์ซ้ำ (ได้ทั้ง `approved`/`emailed` · นับครั้งใหม่) · ยังไม่ตั้งค่าอีเมล 422 · กำลังทำอยู่ 409 |
| POST | `/admin/tax/requests/:id/void` | `payments.manage` | `{ reason }` ยกเลิกใบที่ออกแล้ว (ใบเดิมเก็บไว้ + `voided_at`/`voided_by`/`void_reason`) → คำขอ `voided` + อีเมลแจ้งลูกค้าพร้อมเหตุผล (`emailed` = ส่งแล้วหรือไม่) · ลูกค้าขอใหม่จากรายการเติมเงินเดิมได้ (เลขที่ใหม่) |

### ใบเสร็จรับเงิน
- `GET /receipts` คืนรายการคำสั่งซื้อที่ชำระแล้วและรายการเติมเงินที่อนุมัติแล้วของผู้ใช้ปัจจุบัน
- `GET /receipts/:source/:id/pdf` ออก/ดึง PDF จาก bucket ส่วนตัวและคืน signed URL อายุ 5 นาที
- `POST /receipts/:source/:id/email` ส่ง PDF ไปยังอีเมลของคำสั่งซื้อหรืออีเมลบัญชี (ต้องตั้งค่า Resend หรือ SMTP)
- `source` คือ `order`, `topup` หรือ `gateway`; ลูกค้ากดส่งอีเมลเอง ไม่มีการส่งอัตโนมัติ

ตัวอย่าง:
```bash
curl -X POST $API/api/v1/tax/requests -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"topup_id":"…","buyer_type":"company","buyer_name":"บริษัท ลูกค้า จำกัด","buyer_tax_id":"1234567890121",
       "branch_type":"head","buyer_address":"99/1 ถนน… กรุงเทพฯ 10110","email":"a@b.co","save_profile":true}'
```

## ส่งอีเมลเอกสาร
- ใบเสร็จและใบกำกับภาษีสร้าง/เก็บ PDF ใน bucket ส่วนตัว แล้วลูกค้ากดส่งอีเมลจากหน้าเอกสารเอง
- `tax-invoice-pdf` ลองสร้าง PDF ที่ยังไม่มีซ้ำสูงสุด 3 ครั้ง แล้วแจ้งแอดมิน; งานนี้ไม่ส่งอีเมลอัตโนมัติ
- ใช้ช่องทางกลาง `shared/mail/email.service.ts` (`deliver()`): `RESEND_API_KEY` ก่อน ไม่มีจึงใช้ SMTP (`SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS`) หากไม่ได้ตั้งค่า การส่งจะตอบข้อผิดพลาดที่หน้าเว็บ แต่ยังดาวน์โหลด PDF ได้
- Gmail: เปิด 2-Step Verification → สร้างรหัสผ่านแอป → `smtp.gmail.com` / `465` · ผู้ส่งจะเป็นอีเมล Gmail นั้น
- ทดสอบ: หลังบ้าน → ตั้งค่าระบบ → การ์ด "อีเมลถึงลูกค้า" → ส่งอีเมลทดสอบ (`POST /admin/email/test`)

## เทสต์
`src/database/local/local-supabase.spec.ts` → การออกใบกำกับอัตโนมัติ, การเข้าถึงเฉพาะเจ้าของ, PDF และการยกเลิก
`tax-pdf.spec.ts` / `receipt-pdf.spec.ts` (ไฟล์ PDF) · `shared/mail/email.smtp.spec.ts` (แนบไฟล์)
