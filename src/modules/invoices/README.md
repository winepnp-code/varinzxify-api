# ใบกำกับภาษี (invoices)

> สำหรับเจ้าของร้านและ AI · แผนระยะต่อไปอยู่ที่ `docs/ROADMAP.md` หัวข้อ 2

## กติกา
- ลูกค้าขอได้จาก **การเติมเงินด้วยสลิปที่อนุมัติแล้ว ยอด ≥ `tax.min_topup_satang` (ค่าเริ่มต้น 1,000 บาท)** ภายใน `tax.request_days` วัน
- 1 รายการเติมเงินขอได้ 1 ครั้ง (ถ้าถูกปฏิเสธหรือยกเลิกขอใหม่ได้)
- **ออกเลขที่จริงเมื่อทีมงานสิทธิ์ `payments.manage` อนุมัติเท่านั้น** (`approve_tax_request()` ในฐานข้อมูลตรวจซ้ำทุกเงื่อนไข)
- ชื่อรายการในใบ 6 แบบอยู่ใน `tax-items.ts` ระบบแนะนำจากสินค้าที่ใช้ยอดเติมซื้อ แอดมินเปลี่ยนได้ตอนอนุมัติ
- ใบแบบเดิม (ต่อคำสั่งซื้อ ออกทันที) ปิดแล้ว ใบที่เคยออกไปยังอยู่ใน `tax_invoices`

## ไฟล์
| ไฟล์ | หน้าที่ |
| --- | --- |
| `invoice.controller.ts` | เส้นทาง API ทั้งหมด |
| `tax.service.ts` | ตรรกะ: ขอ/แก้/ยกเลิก/ข้อมูลภาษีที่บันทึก/คิวแอดมิน/อนุมัติ/ส่งอีเมล |
| `tax-items.ts` | ชื่อรายการในใบ 6 แบบ + การเดาจากหมวด/ชนิดสินค้า |
| `tax-pdf.ts` | วาดไฟล์ PDF A4 (ฟอนต์ Sarabun ใน `assets/fonts/`) + จำนวนเงินเป็นตัวอักษร `bahtText` |
| `tax-document.ts` | สร้าง PDF → เก็บใน bucket `tax-invoices` → ส่งอีเมลแนบไฟล์ · ลองใหม่สูงสุด 3 ครั้ง · งาน `tax-invoice-pdf` · signed URL |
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
| GET | `/admin/tax/requests?status=` | `payments.manage` | `{ items, item_names }` |
| POST | `/admin/tax/requests/:id/review` | `payments.manage` | `{ decision: 'approve'\|'changes'\|'reject', item?, note? }` (ขอแก้/ปฏิเสธต้องมี note) |
| POST | `/admin/tax/requests/:id/resend` | `payments.manage` | สร้าง PDF + ส่งอีเมลแนบไฟล์ซ้ำ (ได้ทั้ง `approved`/`emailed` · นับครั้งใหม่) · ยังไม่ตั้งค่าอีเมล 422 · กำลังทำอยู่ 409 |
| POST | `/admin/tax/requests/:id/void` | `payments.manage` | `{ reason }` ยกเลิกใบที่ออกแล้ว (ใบเดิมเก็บไว้ + `voided_at`/`voided_by`/`void_reason`) → คำขอ `voided` + อีเมลแจ้งลูกค้าพร้อมเหตุผล (`emailed` = ส่งแล้วหรือไม่) · ลูกค้าขอใหม่จากรายการเติมเงินเดิมได้ (เลขที่ใหม่) |

ตัวอย่าง:
```bash
curl -X POST $API/api/v1/tax/requests -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"topup_id":"…","buyer_type":"company","buyer_name":"บริษัท ลูกค้า จำกัด","buyer_tax_id":"1234567890121",
       "branch_type":"head","buyer_address":"99/1 ถนน… กรุงเทพฯ 10110","email":"a@b.co","save_profile":true}'
```

## ส่งอีเมลใบกำกับ (แนบ PDF)
- อนุมัติ → `deliverTaxInvoice()` ใน `tax-document.ts` ทำทันที: คำขอ `generating` → สร้าง PDF เก็บ `tax-invoices/<user>/<invoice_no>.pdf` → อีเมลแนบไฟล์ → `emailed`
- ล้มเหลว → กลับเป็น `approved` + `tax_invoices.pdf_attempts`/`pdf_error` · งาน `tax-invoice-pdf` (ทุก 5 นาที) ลองต่อจนครบ 3 ครั้ง แล้วแจ้งแอดมิน (ในเว็บ + Telegram) และหยุด · แอดมินกดส่งซ้ำ = นับใหม่
- ใช้ช่องทางกลาง `shared/mail/email.service.ts` (`deliver()`): `RESEND_API_KEY` ก่อน ไม่มีจึงใช้ SMTP (`SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS`) ไม่มีทั้งคู่ = ไม่ส่ง (คำขอค้าง `approved` กดส่งซ้ำได้)
- Gmail: เปิด 2-Step Verification → สร้างรหัสผ่านแอป → `smtp.gmail.com` / `465` · ผู้ส่งจะเป็นอีเมล Gmail นั้น
- ทดสอบ: หลังบ้าน → ตั้งค่าระบบ → การ์ด "อีเมลถึงลูกค้า" → ส่งอีเมลทดสอบ (`POST /admin/email/test`)

## เทสต์
`src/database/local/local-supabase.spec.ts` → "tax invoice: top-ups of 1,000+ only, approval required, owner-only access" (รวม PDF/ลิงก์ดาวน์โหลด/ลองใหม่ 3 ครั้ง)
`tax-pdf.spec.ts` (ไฟล์ PDF + `bahtText`) · `shared/mail/email.smtp.spec.ts` (แนบไฟล์)
