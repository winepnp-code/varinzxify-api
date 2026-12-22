# แผนระบบและ API ในอนาคต (ROADMAP)

> เอกสารนี้เขียนให้เจ้าของร้านและ AI อ่าน **ก่อนเริ่มงานระบบใหม่ทุกครั้ง ให้อ่านหัวข้อของระบบนั้นก่อน**
> แล้วทำตามสัญญา API ที่เขียนไว้ ถ้าต้องเปลี่ยนสัญญา ให้แก้เอกสารนี้ในงานเดียวกัน
> อัปเดตล่าสุด: 2026-12-11

สัญลักษณ์สถานะ: ✅ ทำแล้ว · 🟡 มีบางส่วน · ⬜ ยังไม่ทำ

## 0. กติกาที่ทุกระบบต้องทำตาม (ทั้งระบบเก่าและใหม่)

1. **API อยู่ใต้ `/api/v1`** ตอบเป็น `{ "data": ..., "meta"?: ... }` และถ้าผิดพลาดตอบ `{ "error": { "code", "message" } }` (ข้อความภาษาไทย)
2. **1 ระบบ = 1 โฟลเดอร์** `varinzxify-api/src/modules/<ระบบ>/` ประกอบด้วย `*.controller.ts` (เส้นทาง), `*.service.ts` (ตรรกะ), `dtos/` (zod), `README.md` (รายการ API ภาษาไทย)
   แล้วลงทะเบียน controller ใน `src/app.module.ts`
3. **สิทธิ์ตรวจที่ API เสมอ** ด้วย `requireActor` (ลูกค้า) / `requirePermission(actor, '<สิทธิ์>')` (ทีมงาน) หน้าเว็บมีหน้าที่แค่ซ่อนปุ่ม
4. **ข้อมูลของคนอื่นตอบ 404 ไม่ใช่ 403** (กันเดาว่ามีรายการอยู่จริง · IDOR) — ดูตัวอย่างใน `invoices/tax.service.ts`
5. **ค่าตั้งใหม่**: เพิ่มใน `settingSchemas` (มี `.default()` ทุกช่อง) + `SETTING_KEYS` ทั้ง 2 ฝั่ง + แถวเริ่มต้นใน migration
6. **ฐานข้อมูล**: migration ใหม่เท่านั้น · enum ใหม่แยกไฟล์ · เงิน/สต๊อกเปลี่ยนผ่านฟังก์ชัน SQL ที่ล็อกแถว (`for update`) เพื่อกันตัดซ้ำ
7. **งานช้าทำเบื้องหลัง** (อีเมล, Telegram, PDF, บีบอัดรูป) ผ่าน `src/jobs/` อย่าทำให้ผู้ใช้รอ
8. **ทุกระบบเปิด/ปิดแยกกันได้** จากหลังบ้าน และมีเทสต์ใน `src/database/local/local-supabase.spec.ts`
9. **หน้าเว็บ** ใช้ชุด UI กลาง (`varinzxify-client/CLAUDE.md`) และสีจาก token ธีมเท่านั้น

## 1. ระบบที่มีอยู่แล้ว (สรุป)

| ระบบ | สถานะ | โฟลเดอร์ API | เส้นทางหลัก |
| --- | --- | --- | --- |
| สินค้า / หมวด / ตะกร้า / สั่งซื้อ / ชำระเงิน | ✅ | products, categories, cart, orders, payments | `/products`, `/cart`, `/orders`, `/payments` |
| ช่องทางขาย (ร้านค้า · เติมเงิน · เติมเกม · ฟอนต์) | ✅ | channels | `/channels` — ดู `src/modules/channels/README.md` |
| ร้านฟอนต์ + ใบอนุญาต (เครือ/แท็ก/ทดลองพิมพ์/ชุดฟอนต์/PDF+QR/หน้าตรวจสอบ) | ✅ (รวมอัปเกรดสิทธิ์จ่ายส่วนต่าง · แนะนำ/ขายดี · โปรจับคู่/ซื้อครบ N ฟอนต์) | fonts | `/fonts/...` — ดู `src/modules/fonts/README.md` |
| กระเป๋าเงิน (สลิป + PromptPay/TrueMoney อัตโนมัติ) | ✅ | wallet | `/wallet` |
| เติมเกมผ่าน wePAY (ช่องทางแยก) | ✅ ระยะ 1 | game-topup, orders/game-delivery.ts | `/game-topup/...` — ดูหัวข้อ 2.5 และ `src/modules/game-topup/README.md` |
| รับรหัสยืนยันจากอีเมล (code.<โดเมน>) | ✅ ระยะ 1 | mail-codes | `/mail-codes` — ดูหัวข้อ 2.6 และ `src/modules/mail-codes/README.md` |
| ใบกำกับภาษีจากการเติมเงิน | ✅ ระยะที่ 1 + 2 (PDF จริงแนบอีเมล) | invoices | `/tax/...` — ดูหัวข้อ 2 |
| เอฟเฟกต์เทศกาล (หิมะ ซากุระ ฯลฯ) + ตัวโหลด/ปุ่ม | 🟡 | settings (`effects`, `ui`) | ยังไม่มีเอฟเฟกต์จิ้มจอ/ลายเส้นลอย — ดูหัวข้อ 3 |
| เลขาส่วนตัว | ✅ | secretary | `/admin/secretary` |
| แจ้งเตือนในเว็บ / อีเมล | 🟡 | notifications, shared/mail, shared/notify | อีเมลถึงลูกค้าส่งผ่าน Resend หรือ SMTP (เช่น Gmail) ตาม env ฝั่ง API (`shared/mail/email.service.ts` → `deliver()`) · สถานะ/ส่งทดสอบ `GET /admin/email` · `POST /admin/email/test` (การ์ดในหน้าตั้งค่าระบบ) · Telegram ใช้ได้แล้ว (`shared/notify/telegram.ts`, คิว outbox) ดูหัวข้อ 5 |
| แอปพรีเมียม (สต๊อกรายจอ) | ✅ ระยะ 1–3 | premium | `/premium/...` — ดู `src/modules/premium/README.md` |
| ไอคอน / โลโก้แอปของสินค้า | ✅ | products (`products.icon`) | เลือกที่หน้าแก้สินค้า (ไอคอนเส้น หรือโลโก้แอป `brand:<ชื่อ>`) · หน้าเว็บแสดง รูปที่อัปโหลด → โลโก้ → ไอคอนหมวด · หน้าเว็บไม่ใช้อิโมจิ (ยกเว้นข้อความ Telegram/อีเมล) |
| พื้นที่เก็บข้อมูล + เพดานสำหรับเว็บเช่า | ✅ | admin (`storage.service.ts`) | `GET /admin/storage` (หน้า `/admin/storage`) · DB `storage_usage()` · เพดานจาก env `SITE_STORAGE_LIMIT_MB` (ผู้เช่าแก้ไม่ได้) · เต็ม = อัปโหลดรูปร้าน 422 `storage_full` แต่สลิปลูกค้ายังได้ · ≥ 80% = งานค้างใน Dashboard + Telegram วันละครั้ง (`on_storage`) |
| ลบสลิป/ประวัติเก่าอัตโนมัติ | ✅ | admin (`retention.service.ts`) | งาน cron `cleanup` ตี 3:30 · ค่าตั้ง `retention` (เปิด/ปิด · วันเก็บสลิป ≥30 · ประวัติทีมงาน ≥90 · บันทึกอื่น ≥7) · ลบเฉพาะไฟล์รูปสลิปที่ตรวจแล้ว (แถวการเงินเก็บครบ + `file_deleted_at`) · สลิปเติมเงินที่ขอใบกำกับภาษีไม่ลบ · `GET /admin/retention` · `POST /admin/retention/run` |
| ศูนย์คู่มือ (แอดมิน + ลูกค้า) | ✅ | help | `GET /help/articles` · CRUD `/admin/help/articles` (`content.manage`) — คู่มือหลักอยู่ใน `varinzxify-client/src/content/guides/` · ดู `src/modules/help/README.md` |
| เมนูหลังบ้านจัดตามงาน + แท็บ | ✅ | (หน้าเว็บ) `admin-menu.ts`, `section-tabs.tsx` | 7 กลุ่มตามงาน · หน้าที่เกี่ยวกันรวมเป็นแท็บ (ตัวเลขงานค้างรวมจากแท็บ) · ซ่อนเติมเกมเมื่อปิดช่องทาง · ระบบอนาคตแสดง "เร็ว ๆ นี้" (ตกแต่งร้าน API พาร์ทเนอร์ สำรองข้อมูล) · เพลงประจำร้านเปิดใช้แล้ว — เพิ่มหน้าใหม่ให้ใส่เป็นแท็บของรายการที่ทำงานเดียวกันก่อน |

---

## 2. ใบกำกับภาษี (Tax Invoice)

**กติกาของเจ้าของร้าน**
- ขอได้จาก **รายการเติมเงินด้วยสลิปที่อนุมัติแล้ว ยอด ≥ 1,000 บาทต่อรายการ** (ไม่ใช่ต่อคำสั่งซื้อสินค้า) ตั้งค่าได้ที่ `tax.min_topup_satang`
- **ห้ามออกฉบับจริงก่อนผู้มีสิทธิ์ (`payments.manage`) อนุมัติ** — ตรวจซ้ำในฐานข้อมูล `approve_tax_request()`
- ชื่อรายการในใบ 6 แบบ (`modules/invoices/tax-items.ts`) **ระบบแนะนำ แอดมินยืนยัน**:

| รหัส | ประเภทสินค้า | ชื่อในใบกำกับ |
| --- | --- | --- |
| `entertainment` | แอปดูหนัง ฟังเพลง | Digital Entertainment Services |
| `digital_subscription` | แอปพรีเมียมทั่วไป | Digital Subscription Services |
| `game_topup` | เติมเกม | Online Game Top-up Services |
| `software_subscription` | โปรแกรมทำงาน | Software Subscription Services |
| `gift_card` | บัตรของขวัญ | Digital Gift Card |
| `digital_services` | บริการดิจิทัลอื่น ๆ | Digital Services |

  การแนะนำ: ดูว่ายอดเติมรอบนั้นถูกใช้ซื้อสินค้าหมวดไหนมากที่สุดภายใน 60 วัน (`categories.invoice_item` หรือเดาจากชนิดสินค้า) ยังไม่ได้ใช้ = `digital_services`

**สถานะ**: `pending` รอตรวจสอบ → `needs_changes` ขอแก้ไข → `approved` อนุมัติ/ออกเลขที่ → `generating` กำลังสร้างเอกสาร (ระยะ 2) → `emailed` ส่งอีเมลแล้ว · `rejected` ปฏิเสธ · `cancelled` ยกเลิก

### ระยะที่ 1 ✅ (ทำแล้ว)
| เมธอด | เส้นทาง | ใคร | ทำอะไร |
| --- | --- | --- | --- |
| GET | `/tax/eligible` | ลูกค้า | รายการเติมเงินที่ขอได้ + ขั้นต่ำ + ระยะเวลา |
| GET | `/tax/requests` | ลูกค้า | คำขอของฉัน + เลขที่ใบ |
| POST | `/tax/requests` | ลูกค้า | ส่งคำขอ `{ topup_id, buyer_type, buyer_name, buyer_tax_id, branch_type, branch_no?, buyer_address, email, phone?, note?, save_profile? }` |
| PATCH | `/tax/requests/:id` | ลูกค้า | แก้ข้อมูล (pending/needs_changes) → กลับเป็น pending |
| POST | `/tax/requests/:id/cancel` | ลูกค้า | ยกเลิกก่อนอนุมัติ |
| GET/POST | `/tax/profiles` | ลูกค้า | ข้อมูลภาษีที่บันทึกไว้ (สูงสุด 10 ชุด) |
| DELETE | `/tax/profiles/:id` | ลูกค้า | ลบข้อมูลภาษี |
| GET | `/tax/invoices/:id` | เจ้าของ/ทีมการเงิน | เอกสารใบกำกับ (หน้าเว็บพิมพ์เป็น PDF) |
| GET | `/admin/tax/requests?status=` | payments.manage | คิว + รายชื่อรายการ 6 แบบ |
| POST | `/admin/tax/requests/:id/review` | payments.manage | `{ decision: approve\|changes\|reject, item?, note? }` |
| POST | `/admin/tax/requests/:id/resend` | payments.manage | ส่งอีเมลซ้ำ |

หน้าเว็บ: `/account/tax-invoices` (ขอ/ติดตาม), `/account/tax-invoices/[id]` (เอกสาร A4 + ปุ่มบันทึก PDF), `/admin/tax-requests` (ตรวจ)

### ระยะที่ 2 ✅ PDF ฝั่งเซิร์ฟเวอร์ + Telegram (ทำแล้ว)
- ✅ สร้าง PDF จริงด้วย `pdf-lib` + `@pdf-lib/fontkit` + ฟอนต์ Sarabun (OFL, `assets/fonts/`) ใน `modules/invoices/tax-pdf.ts` เก็บใน bucket ส่วนตัว `tax-invoices/<user>/<invoice_no>.pdf` (migration `20270102000000_tax_invoice_pdf.sql`)
  - ต้องฝังฟอนต์แบบ subset: แบบไม่ตัด pdf-lib ใส่ความกว้างผิดให้วรรณยุกต์ที่ซ้อนบนสระบน (เกิดช่องว่างกลางคำ)
- ✅ งานเบื้องหลัง `tax-invoice-pdf` (ทุก 5 นาที · `modules/invoices/tax-document.ts`): approved → `generating` → สร้างไฟล์ → แนบอีเมล → `emailed`
  ล้มเหลว = นับ `tax_invoices.pdf_attempts` ครบ 3 ครั้งหยุดลอง + แจ้งแอดมิน (แจ้งเตือนในเว็บทีม `payments.manage` + Telegram สวิตช์ `on_tax_request`) · `generating` ค้างเกิน 10 นาทีปล่อยลองใหม่
  ยังไม่ตั้งค่าอีเมล = สร้าง PDF เก็บไว้ คำขอคง `approved` · ตอนอนุมัติทำทันทีครั้งแรก ไม่ต้องรองาน
- ✅ API ใหม่: `GET /tax/invoices/:id/pdf` → `{ url, filename, expires_in: 300 }` signed URL อายุ 5 นาที (เจ้าของ หรือทีมงาน `payments.manage` เหมือนหน้าเอกสาร · ใบที่ยกเลิกแล้ว = 404) · ยังไม่มีไฟล์ = สร้างให้ก่อน
- ✅ `POST /admin/tax/requests/:id/resend` สร้าง PDF + ส่งอีเมลแนบไฟล์ใหม่ นับครั้งใหม่ ใช้ได้ทั้ง `approved` และ `emailed`
- ✅ แจ้งเจ้าของร้านเมื่อมีคำขอใหม่ผ่าน Telegram (หัวข้อ 5)
- ✅ ยกเลิกใบ: `POST /admin/tax/requests/:id/void { reason }` → `voided_at` (ห้ามลบใบที่ออกแล้ว) · ลูกค้าขอใบใหม่ได้เลขที่ใหม่ · ไฟล์ PDF ของใบเดิมเก็บไว้ แต่ขอลิงก์ไม่ได้แล้ว
- ⬜ ยังไม่ทำ: ใบลดหนี้ (credit note) แยกเอกสาร · หน้าหลังบ้านแสดงจำนวนครั้งที่ล้มเหลว/ข้อความผิดพลาดของแต่ละใบ

---

## 2.5 เติมเกมผ่าน wePAY (ช่องทางแยก)

รายละเอียด API/สถานะ/ความปลอดภัย/วิธีตั้งค่า: `src/modules/game-topup/README.md`

### ระยะที่ 1 ✅ (ทำแล้ว)
- เติมเกม (`gtopup`) จ่ายด้วยยอดเงินในกระเป๋า → ส่ง wePAY → webhook ยืนยันซ้ำด้วย `get_output` → สำเร็จ/คืนเงินอัตโนมัติ
- หน้าร้าน `/games` (รายชื่อเกม), `/games/[slug]` (แพ็กเกจ + UID + ยืนยัน), `/games/orders/[id]` (สถานะอัปเดตเอง)
- ตั้งค่าเชื่อม wePAY (ชื่อผู้ใช้/รหัสผ่าน/IP เซิร์ฟเวอร์) เองในหลังบ้าน → บันทึกแล้วล็อก ปลดล็อกได้เฉพาะ super_admin (พิมพ์ยืนยัน + แจ้งเตือน + audit) · เทียบ IP ขาออกตอนนี้กับที่ลงทะเบียน
- รองรับ [VPS และ HTTPS Proxy](../scripts/wepay-proxy/README.md) สำหรับ wePAY ผ่าน `WEPAY_PROXY_URL` · `GET /admin/system/status` เพิ่ม `wepay_proxy` (ไม่ตั้งเป็น null) พร้อม IP ขาออก, IP ที่บันทึก, ผลเทียบ, เวลาตอบกลับและเวลาตรวจ · งาน monitor แจ้งผู้ดูแลและ Telegram เมื่อมีปัญหาหรือกลับมาปกติ
- หลังบ้าน `/admin/game-topup` (สถานะเชื่อม, ยอดเงิน wePAY, นำเข้าเกม + % กำไร), `/admin/game-delivery` (ลองใหม่/ยืนยัน/คืนเงิน)
- cron `deliver-game` ทุกนาที · บันทึก webhook ทุกครั้งใน `provider_callbacks`

### ระยะที่ 2 🟡 (ส่วนที่ทำได้โดยไม่ต้องมีบัญชี wePAY จริง ทำแล้ว)
- ✅ **บัตรเงินสด/บัตรเกม (`cashcard`)** + **เติมเงินมือถือ (`mtopup`)**: ทำไว้แล้วก่อนหน้า (migration 20261219000100 · แท็บในหลังบ้าน · รหัสบัตรเข้ารหัสเก็บใน `inventory`)
- ✅ **ซิงก์ราคา/แพ็กเกจอัตโนมัติ**: ทำไว้แล้ว ทุก 10 นาที (cron `wepay-sync` · `wepay-sync.ts`)
- ✅ **งานค้างตรวจ → แจ้งทีมงาน**: trigger `game_review_alert` แจ้งในเว็บ (ทีม orders.manage) + Telegram สวิตช์ `on_game_review` (ไม่ส่ง UID/เบอร์ · ไม่แจ้ง Telegram ของคำสั่งซื้อทดสอบ) — migration 20270103000000
- ✅ **ยอดเงิน wePAY ต่ำ**: cron `wepay-balance` ทุกชั่วโมง ต่ำกว่า `game_topup.low_balance_baht` (ค่าเริ่มต้น 500 · 0 = ปิด) → แจ้งในเว็บ + Telegram `on_wepay_balance` วันละไม่เกิน 1 ครั้ง
- ✅ **รายงานกำไร/ต้นทุนรายวัน**: `GET /admin/game-topup/report?days=` (reports.financial) + การ์ดใน `/admin/game-topup` (7/30/90 วัน แยกเกม/มือถือ/บัตร · ยอดขายหักคูปองตามสัดส่วน)
- ✅ **จ่ายบิล (`billpay`)**: หน้า `/bills` · เฉพาะไฟฟ้า/เน็ต/มือถือรายเดือน/ทีวี/ทางด่วน (ไม่รับบัตรเครดิต/สินเชื่อ) · ยอดบิล + ค่าบริการ · migration 20270108000000–000100 · ⬜ ยืนยันชื่อช่อง ref2/ref3 กับ wePAY (ลองจ่ายจริง) · ⬜ บิลบังคับบาร์โค้ด (ประปา/ขนส่ง) ต้องมีช่องบาร์โค้ด
- ⬜ ดึงเงินคืนเมื่อเติมผิดเบอร์ (`mtopup_refund_api.php` ภายใน 2 วัน) — ยังไม่มีเอกสารรูปแบบคำขอ/คำตอบของ API นี้ ต้องได้จาก wePAY ก่อน
- ⬜ จ่ายด้วยช่องทางอื่นนอกจากกระเป๋า (PromptPay อัตโนมัติ) → `place_order` ยังบังคับ wallet สำหรับเติมเกม (เปลี่ยนเส้นทางเงิน ต้องออกแบบคืนเงินนอกกระเป๋าก่อน)
- ⬜ ผู้ให้บริการสำรอง: เพิ่ม object ใหม่ใน `game-topup/game-provider.ts` + รูปแบบ provider_sku ใหม่ แล้วเลือกใน `pickProvider()` (รอเลือกเจ้า)

---

## 2.6 รับรหัสยืนยันจากอีเมล (Streaming verification hub)

**ทำแล้ว (ระยะ 1)**
- หน้าร้าน `/code` + `code.<โดเมน>` → เลือกบริการ (Netflix, Disney+, TrueID, ChatGPT, HBO Max, Prime Video) + อีเมล → รหัส/ลิงก์ยืนยันล่าสุดภายใน 15 นาที
- ค้นกล่องอีเมลร้านผ่าน IMAP (ตั้งในหลังบ้าน /admin/mail-codes บันทึกแล้วล็อก) · ค่าเริ่มต้นให้เฉพาะลูกค้าที่ซื้อบัญชีอีเมลนั้น
- ไม่ส่งลิงก์รีเซ็ตรหัสผ่าน/จัดการบัญชี · บันทึกทุกการค้น · จำกัด 6 ครั้ง/นาที

**ระยะถัดไป**
- ปุ่ม "รับรหัส" ในหน้าคำสั่งซื้อ (เติมอีเมล/บริการให้อัตโนมัติจากสินค้าที่ซื้อ)
- แจ้งเตือนทีมงานเมื่อมีคนค้นอีเมลที่ไม่ใช่ของตัวเองซ้ำๆ (denied หลายครั้ง)
- รับอีเมลแบบ webhook (Cloudflare Email Routing) แทน IMAP เพื่อความเร็ว

## 2.7 ขายและส่งแอปพรีเมียมอัตโนมัติ (สต๊อกรายจอ) — รายละเอียด `src/modules/premium/README.md`

### ระยะที่ 1 ✅ (ทำแล้ว)
- แม่แบบฟอร์ม
  - ชนิดช่อง: อีเมล รหัสผ่าน จอ 1–10 PIN (แยกตามจอได้) วันเวลาหมดอายุ ลิงก์เชิญ โค้ด หมายเหตุ ข้อความ
  - แบ่งเป็นช่องสต๊อก / ช่องลูกค้ากรอกก่อนซื้อ / ช่องส่งมอบ
  - ลากเรียงได้ มีตัวอย่างหน้าร้านและการ์ดส่งมอบ
- คลังกฎ `rule_sets`
  - ช่วงก่อน/หลัง/ทั้งสอง · version อัตโนมัติ
  - ผูกหลายชุดต่อแพ็กเกจและเรียงลำดับได้
  - สำเนาลงออเดอร์ตอนซื้อ
- เพิ่มสต๊อกหลายฟอร์มในหน้าเดียว: รอบรับเข้า → ชุด → หน่วยรายจอ
  - ดูสรุปก่อนบันทึก ข้อมูลไม่ครบ = ร่าง กดบันทึกซ้ำไม่สร้างซ้ำ
  - กรองตามสถานะ/วันหมดอายุ · พักขายทั้งชุด + ออเดอร์ที่ได้รับผลกระทบ
  - คัดลอกฟอร์ม/รอบรับเข้า (ไม่รวมความลับ) · คัดลอกสินค้า
- ซื้อทันทีด้วยยอดเงิน ไม่มีการจอง
  - ธุรกรรมเดียว `buy_now`: ล็อกแถวแพ็กเกจ + `skip locked` + idempotency key
  - ไม่ซื้อบางส่วน · ใช้ส่วนลด VIP เดิม
  - แจ้งเตือนล้มเหลวไม่กระทบเงินหรือสต๊อก
- การ์ดรับสินค้า
  - «คัดลอกช่องนี้» · «คัดลอกรายการนี้» · «คัดลอกที่เลือก» · «คัดลอกทั้งรอบซื้อ» · แบบย่อ/เต็ม · เวลาไทย
  - เจ้าของออเดอร์และแอดมินเท่านั้น
- หน่วยหมดอายุเปลี่ยนเป็น `expired` อัตโนมัติ (cron `premium-expire` ทุก 15 นาที)

### ระยะที่ 2 ✅ ลดงานแอดมินและดูแลหลังขาย (ตามแผนเจ้าของ)
- ✅ **พักขายทั้งชุด** + ดูออเดอร์ที่ได้รับผลกระทบ + แจ้งลูกค้าทุกคนในชุด
- ✅ **เคลมรายจอ**
  - ลูกค้าแจ้งจากการ์ดรับสินค้า → จอเดิมรอตรวจ
  - **แอดมินเปลี่ยนเฉพาะจอนั้น** ได้ 2 แบบ: ระบบเลือกจอว่างให้ หรือเลือกจอเอง หรือจะไม่อนุมัติก็ได้
  - เก็บประวัติสิทธิ์เดิม/ใหม่ใน `premium_claims`
  - จอเดิมไม่กลับมาขายเองจนแอดมินตรวจ
- ✅ **คิวงานหลังบ้าน** (`/admin/premium` แท็บ «งานค้าง») มี 4 หมวด:
  - รายการส่งมีปัญหา (ส่งใหม่ได้โดยอ้างออเดอร์เดิม)
  - เคลมรอตรวจ + จอเดิมรอตรวจ
  - สต๊อกใกล้หมด
  - ชุดใกล้หมดอายุ (7 วัน)
- ✅ **นำเข้า CSV พร้อมพรีวิวและตรวจรายการซ้ำ**
  - 1 แถว = 1 จอ และรวมบัญชีเดียวกันเป็นฟอร์มเดียว
  - ตรวจซ้ำทั้งในไฟล์และกับสต๊อกเดิม
  - บันทึกที่ซ้ำได้เฉพาะเมื่อแอดมินติ๊กยืนยัน
- ✅ **อัปเดตสต๊อกหลายรายการ**: ติ๊กหลายจอ / ทั้งชุด → พักขาย · เปิดขาย · ตรวจแล้ว ขายต่อได้ · ยกเลิกจอ
- ✅ **แจ้งเตือนใกล้หมด**
  - เมื่อจอว่างเหลือ ≤ เกณฑ์ ระบบแจ้งเตือนในเว็บถึงพนักงานสต๊อก 1 ครั้ง
  - เติมแล้วรีเซ็ต · มีป้ายตัวเลขบนเมนู
- ✅ (ส่วนเสริมจากระยะ 1) แยก «สิทธิ์ใช้ได้ถึง» · «ลิงก์หมดอายุ» (ช่อง `link_expires_at`) · «แจ้งเคลมได้ถึง»
- ✅ (ส่วนเสริมจากระยะ 1) การ์ดรับสินค้าในหน้า «สินค้าของฉัน» และ «ประวัติการสั่งซื้อ» + สถานะรอส่งของแพ็กเกจที่ไม่ได้ส่งทันที

### ระยะที่ 3 ✅ ขยายระบบ (ตามแผนเจ้าของ — รายละเอียดและสิ่งที่ยังรอคีย์จริงอยู่ใน `src/modules/premium/README.md` หัวข้อ "ระยะ 3")
- ซื้อซ้ำ/ต่ออายุ (ต่อจอเดิมของลูกค้า)
- แจ้งหมดอายุ (แจ้งลูกค้าก่อนสิทธิ์หมด)
- รายงานต้นทุนและกำไรตามรอบรับเข้า (`stock_receipts.cost_satang` ÷ จอที่ขายได้)
- โควตาตัวแทน + ราคาตัวแทนตามบทบาท (เจ้าของสั่งให้ทำพร้อมกันในระยะนี้ · ตอนนี้มีแค่ส่วนลด VIP)
- Telegram (แจ้งร้าน: สต๊อกใกล้หมด เคลมใหม่ ส่งไม่สำเร็จ — หัวข้อ 5)
- รายงานทางอีเมล
- API จัดสรรสิทธิ์ที่ผู้ให้บริการรองรับ
- จ่ายตรง QR/บัตร (ตัดสต๊อกหลังยืนยันยอดจริง ยังไม่มีการจอง)
- งานเทคนิค:
  - ทดสอบโหลดซื้อพร้อมกันบน Postgres จริง
  - หมุนกุญแจเข้ารหัส `INVENTORY_ENCRYPTION_KEY`

---

## 3. Magic Decoration Studio (เอฟเฟกต์และลูกเล่นเว็บไซต์) ⬜

**เป้าหมาย**: เจ้าของเลือก/เปิด–ปิดลูกเล่นทั้งหมดจากหลังบ้านได้ ไม่ต้องแก้โค้ด
**กติกา**: ใช้ **SVG ลายเส้นบาง (line art)** เท่านั้น สีตามธีม (`currentColor` + token) · **ไม่บังข้อความ/สินค้า และไม่ขวางการคลิก** (`pointer-events: none`, z-index ใต้ overlay) · หยุดเองเมื่อผู้ใช้ตั้ง `prefers-reduced-motion` หรือ `ui.motion = off` · ไม่ใช้รูปใหญ่/ตัวการ์ตูนเต็มตัว

**ลายเส้น (ทะเบียน `components/effects/decor-icons.ts` ฝั่งเว็บ)**: heart, heart_glow, star, sparkle, cat, rabbit, dog, paw, moon, cloud, flower, bow, bubble, bubble_burst, snowflake, lightning, web, diamond, crown, random

**ค่าตั้ง (setting key ใหม่ `decor`, public)** — ทุกช่องมี default, ระบบย่อยเปิดปิดแยกกัน:
```jsonc
{
  "click":    { "enabled": true,  "shape": "cat", "color": "theme", "size": 22, "count": 6, "stroke": 1.5, "duration_ms": 800, "opacity": 0.85 },
  "floating": { "enabled": false, "set": "flowers_sparkle", "direction": "up|down|left|right|diagonal|random",
                "speed": 1, "size": 18, "count": 12, "opacity": 0.6, "area": "full|edges|hero" },
  "trail":    { "enabled": false, "shape": "sparkle", "length": 8 },
  "cursor":   { "enabled": false, "shape": "paw" },
  "background": { "enabled": false, "pattern": "dots|hearts|stars", "opacity": 0.05 },
  "festive":  { "enabled": true },               // ใช้ตาราง effects เดิม (เทศกาลตามวัน)
  "on_purchase": { "enabled": true,  "shape": "confetti" },   // เอฟเฟกต์ซื้อสำเร็จ
  "on_topup":    { "enabled": true,  "shape": "coins" },      // เติมเงินสำเร็จ
  "on_stars":    { "enabled": true,  "shape": "star" },       // ได้ดาวสะสม
  "page_transition": { "enabled": false, "style": "fade" },
  "loading":     { "enabled": false },
  "color_mode":  "theme|festive|custom|random|gradient", "custom_color": "#c77d9b"
}
```
- สี `color`: `theme` (ตาม `--primary`), `festive`, `custom`, `random`, `gradient` (เส้นไล่สีแบบเบา ไม่ใช้ canvas filter หนัก)
- เอฟเฟกต์เหตุการณ์ (ซื้อ/เติม/ดาว) เรียกจากหน้าเว็บด้วย `celebrate('purchase'|'topup'|'stars')` หลังได้ผลสำเร็จจาก API

**API** (ใช้ระบบค่าตั้งเดิม ไม่ต้องสร้าง module ใหม่):
| เมธอด | เส้นทาง | ใคร |
| --- | --- | --- |
| GET | `/storefront/settings` (มี `decor`) | สาธารณะ |
| GET/PUT | `/admin/settings/decor` | settings.manage |

**หน้าเว็บ**: หลังบ้าน `/admin/settings/decor` = Click Effect Studio (พื้นที่ทดลองจิ้ม + ตัวเลือกลาย/สี/ขนาด/จำนวน/ความหนา/เวลา/ความโปร่ง + ปุ่ม "คัดลอกการตั้งค่า" เป็น JSON) และสวิตช์ทุกระบบย่อย · หน้าร้านโหลดเอฟเฟกต์แบบ lazy (dynamic import) เฉพาะที่เปิด
**ทดสอบ**: schema รับ/ปฏิเสธค่าเกินช่วง · e2e คลิกปุ่มผ่านชั้นเอฟเฟกต์ได้ · ไม่มี layout shift (CLS)

---

## 4. Music Studio (เพลงประกอบหน้าร้าน) ✅ v4 (เครื่องดนตรีขยับได้ + เมโลดี้ในตัว + แบบแผงเพลง)

มี 3 แหล่งเพลง (`source`) เลือกที่หลังบ้าน:

**แหล่ง `melody` — เมโลดี้ในตัว (v4)**
- ไม่ต้องมีลิงก์: สร้างเสียงในเบราว์เซอร์ด้วย Web Audio (`melody-player.ts`) · ทำนองแต่งเองสั้นๆ วนได้ 7 ทำนอง (`melodies.ts`)
  - `melody: "auto"` = ทำนองคู่ของเครื่องดนตรี · เสียงต่างกันตามเครื่อง (กล่องดนตรี/เปียโน/ไวโอลิน/แตรเก่า/วิทยุ)
  - จองโน้ตล่วงหน้า 1.5 วิตามนาฬิกาเสียง → แท็บถูกซ่อนก็ไม่สะดุด · สร้าง AudioContext ตอนลูกค้ากด (กฎ Safari)
  - ภาพเครื่องดนตรีเด้งตามโน้ต (`bumpArt`, Web Animations ไม่ re-render)
- ปุ่ม/แผง/ซ่อน/เปลี่ยนหน้าแล้วเล่นต่อ เหมือนแหล่ง file ทุกอย่าง

**แหล่ง `file` — ปุ่มเครื่องดนตรี (v3)**
- เล่นเฉพาะไฟล์เสียงจากลิงก์โดยตรง (MP3/OGG, https เท่านั้น) ด้วย `<audio>` ตัวเดียว ไม่มีวิดีโอ
  - ลิงก์แชร์ Google Drive / Dropbox แปลงเป็นลิงก์ตรงด้วย `parseAudioLink` (`shared/validators/music.ts`)
- ลูกค้ากดเล่นเอง (ไม่เล่นอัตโนมัติ) · ไม่โหลดไฟล์จนกว่าจะกด (`preload="none"`)
- ปุ่ม 58px เครื่องดนตรีลายเส้นวินเทจ 7 แบบ (v4: SVG แยกชิ้น `art/instrument-art.tsx` แทนรูป webp เดิม)
  - ตอนเล่นแต่ละชิ้นขยับเอง: ปากแตรพอง · แผ่นหมุน · คีย์เปียโนกด · คันชักสี · ลำโพงเต้น · บัลเลต์หมุน · บรรทัดห้าเส้นพลิ้ว
  - กดแล้วเปิดแผง (Popover) ตามแบบที่เลือก `panel`: มินิมอล / โพลารอยด์ / เครื่องเล่นพกพา / ซองแผ่นเสียง / การ์ดคลื่นเสียง (`panels/`)
    มีชื่อเพลง · เล่น/พัก · แถบเวลา (ลากเลื่อนได้, แหล่ง file) · ระดับเสียง · ซ่อนปุ่มเพลง
  - × = ย่อแผง เพลงเล่นต่อ · "ซ่อนปุ่มเพลง" = หยุดเพลงและเอาปุ่มออก (จำในเครื่อง) เปิดกลับจากปุ่มในเมนูบน/เมนูมือถือ
- เสียงเล่นจริง → ชิ้นส่วนขยับ + บรรทัดห้าเส้นพลิ้ว + โน้ต ♪ ♫ ♩ ♬ ลอยทีละตัว (พร้อมกันไม่เกิน 2) · พัก/จบ/เล่นไม่ได้ = หยุดแอนิเมชัน
- พรีวิวหลังบ้านกดเล่นได้จริง · ช่องลิงก์ว่าง = เล่นเมโลดี้ของเครื่องดนตรี (เฉพาะหลังบ้าน)

**แหล่ง `youtube` (v2)**
- ใช้ **YouTube IFrame Player API ตามข้อกำหนดของ YouTube**:
  - **ห้ามซ่อน player ตอนเล่น** ไม่ดึงเสียงอย่างเดียว
  - ปกติแสดงเป็นปุ่มเล็ก → ตอนเล่น วิดีโอ ~200px เด้งขึ้นเหนือปุ่ม (`video-popup.tsx`)
  - ปิดวิดีโอ = หยุดเพลง
- **เริ่มเล่นเอง (เจ้าของสั่ง)** ตั้งได้ด้วย `autoplay`:
  - ลองเล่นมีเสียงทันที
  - เบราว์เซอร์บล็อก → เล่นปิดเสียงแล้วเปิดเสียงเมื่อลูกค้าแตะ/คลิก/กดปุ่มครั้งแรก
- ลูกค้ากดหยุด → จำใน `localStorage` รอบหน้าไม่เล่นเอง
- **แสดงเฉพาะหน้าร้าน**: mount ใน `(main)/layout.tsx` เปลี่ยนหน้าในร้านแล้วเพลงไม่เริ่มใหม่

**งบความเร็ว (ห้ามทำให้แย่ลง)**
- ตอนเปิดหน้าไม่แสดงกล่องและไม่โหลด YouTube
- หน้าโหลดเสร็จ + เครื่องว่าง (~1–1.5 วิ) → ปุ่มขึ้นพร้อมตัวโหลด → โหลด YouTube (~0.5–1 MB)
- `autoplay: false` หรือลูกค้าเคยกดหยุด = ไม่โหลด YouTube จนกว่าจะกดปุ่ม
- แต่ละแบบกล่องแยก chunk (~1 KB gzip) โหลดเฉพาะแบบที่เลือก
- แอนิเมชัน CSS ล้วน (transform/opacity):
  - หยุดเมื่อแท็บถูกซ่อน และเมื่อ `ui.motion = off`
  - ปิดตาม `prefers-reduced-motion`

**ค่าตั้ง (setting key `music`, public)** — migration `20261226000000`, `20261227000000`, `20261228000000`, `20261229000000`
```jsonc
{ "enabled": false,
  "source": "youtube|file|melody", "pages": "all|home|shop",   // ร้านเดิม = youtube · หน้าที่แสดง (ไม่ตรง = ซ่อนปุ่ม + พักเพลง)
  "melody": "auto|lullaby|nocturne|serenade|foxtrot|lofi|swing|waltz",   // แหล่ง melody (auto = ตามเครื่องดนตรี)
  "panel": "minimal|polaroid|pocket|sleeve|wave",                        // แบบแผงเพลง (แหล่ง file/melody)
  "audio_url": null, "audio_title": "",                  // แหล่ง file: ลิงก์ https + ชื่อเพลง
  "instrument": "gramophone|record|piano|violin|radio|musicbox|clef", "floating_notes": true, "tint": "theme|#RRGGBB",
  "style": "vinyl|pill|note|card", "autoplay": true,
  "position": "bottom-left|bottom-right", "default_volume": 25, "loop": true, "shuffle": false,
  "cover_path": null, "cover_url": null,              // รูปปกแผ่นเสียง: อัปโหลด หรือลิงก์รูป/ลิงก์แชร์ Google Drive
  "note_color": "theme|#RRGGBB", "disc_color": "theme|black|#RRGGBB",
  "playlist": [ { "video_id": "dQw4w9WgXcQ", "title": "เพลงประจำร้าน" } ],          // สูงสุด 50
  "festive":  [ { "label": "คริสต์มาส", "from": "12-15", "to": "12-27", "playlist": [ ... ] } ] }   // สูงสุด 12 ช่วง
```
- `style` / `instrument` / `melody` / `panel`:
  - เป็นข้อความ (regex `^[a-z0-9-]{1,30}$`) → เพิ่มแบบใหม่ที่หน้าเว็บได้โดยไม่แก้ API
  - หน้าเว็บไม่รู้จัก → ค่าแรกของทะเบียน (vinyl / gramophone / ตามเครื่องดนตรี / minimal)
- `video_id` ตรวจด้วย `^[A-Za-z0-9_-]{11}$` · ลิงก์แปลงด้วย `parseYoutubeId` / `parseImageLink` (`shared/validators/music.ts`)

**API**: `GET /storefront/settings` (มี `music`) · `GET/PUT /admin/settings/music` (settings.manage)

**CSP** (`varinzxify-client/next.config.ts`)
- `frame-src`: youtube-nocookie / youtube
- `script-src`: youtube.com, s.ytimg.com
- `img-src`: i.ytimg.com, drive.google.com, *.googleusercontent.com
- `media-src 'self' https:` (ไฟล์เสียงแหล่ง file)

**หน้าเว็บ** (`varinzxify-client/src/components/music/`)
- `music-dock.tsx` (ตัวหลัก)
- `use-youtube.ts` (ตัวเล่น)
- `video-popup.tsx`
- `skins/` (registry + แบบกล่อง)
- `music.css`
- แหล่ง file/melody: `instrument-dock.tsx` (หน้าร้าน) · `instrument-widget.tsx` (ปุ่ม+แผง ใช้ร่วมกับพรีวิว) · `use-audio.ts` · `instruments.ts` (ทะเบียน) · `art/instrument-art.tsx` (ภาพ SVG แยกชิ้น) · `panels/` (registry + แบบแผง + ชิ้นส่วนร่วม) · `melodies.ts` + `melody-player.ts` (เมโลดี้ในตัว) · `music-prefs.ts` (ซ่อน/ระดับเสียงในเครื่อง) · `music-restore.tsx` (ปุ่มเปิดกลับในเมนู)
- หลังบ้าน `/admin/settings/music` (`music-editor.tsx` + `music-editor-ui.tsx` + `music-youtube-fields.tsx`): 2 คอลัมน์ ตั้งค่า | พรีวิวติดจอกดเล่นได้

**แผนอนาคตกล่องเพลง** (ยังไม่ทำ)
- ⬜ **แบบเพิ่ม** (1 ไฟล์ใน `skins/` + 1 บรรทัดใน `registry.ts` ไม่แก้ API):
  - เทปคาสเซ็ต
  - แถบ equalizer ขอบจอ
  - ปุ่มเพลงในเมนูบน (ไม่กินพื้นที่ลอยเลย)
- ✅ ~~ลิงก์ไฟล์เสียง MP3/OGG~~ (v3) · ⬜ **อัปโหลดไฟล์เสียงเข้า storage** (ไม่ต้องหาที่ฝากไฟล์เอง, จำกัดขนาด ~5 MB, ต้องเป็นเพลงที่ร้านมีสิทธิ์ใช้)
- ⬜ **หลายเพลงแบบไฟล์**: รายการเพลง + ปุ่มถัดไปในแผง (ใช้ `festive` กับไฟล์ได้ด้วย)
- ⬜ **เครื่องดนตรีเพิ่ม** (วาดใน `art/instrument-art.tsx` + 1 บรรทัดใน `instruments.ts` + ทำนองคู่ใน `melodies.ts`) เช่น แซกโซโฟน · ฮาร์ป · กลอง และ "สีตามเครื่องดนตรี"
- ⬜ **แผงเพลงเพิ่ม** (1 คอมโพเนนต์ใน `panels/panels.tsx` + 1 รายการใน `panels/registry.ts`) เช่น เทปคาสเซ็ต · ตู้เพลงจู๊กบ็อกซ์
- ⬜ **ภาพเต้นตามเพลงไฟล์จริง** (อ่านจังหวะด้วย AnalyserNode — ต้องให้ไฟล์เสียงเปิด CORS) · ⬜ แต่งทำนองเองในหลังบ้าน (กดโน้ตบนคีย์บอร์ด)
- ⬜ **ชื่อ/ภาพปกในแผง** (อัปโหลดรูปปกเพลงแสดงแทนภาพเครื่องดนตรีในแผงโพลารอยด์/พกพา)
- ⬜ **ค่อยๆ เบาเสียงตอนพัก/เปลี่ยนหน้า (fade)** และจำตำแหน่งเพลงเมื่อรีโหลด
- ⬜ **ตั้งเวลา**: เพลงตามช่วงเวลาของวัน (เช้า/ค่ำ) แบบเดียวกับเทศกาล
- ✅ ~~เลือกหน้า~~ (`pages`: ทุกหน้า/หน้าแรก/สินค้า) · ⬜ เลือกหน้าแบบละเอียด (ติ๊กทีละหน้า)
- ✅ ~~ลูกค้าซ่อนปุ่ม~~ (แหล่ง file) · ⬜ ให้แบบ YouTube ซ่อนได้ด้วย
- ⬜ **สถิติ**: นับกดเล่น/หยุด (เมื่อมีระบบ analytics)

---

## 4.5 บัญชีผู้ใช้ (Profile) 🟡 — ข้อมูลส่วนตัว v2
โค้ด: `src/modules/users/` (`user.service.ts` ลูกค้า · `member.service.ts` แอดมิน · `profile-history.ts` ประวัติ) · schema ร่วม `src/shared/validators/profile.ts` · migration `20261230000000_profile_v2.sql`

**กติกา**
- **ชื่อผู้ใช้ (`username`)**: a-z 0-9 _ ยาว 4–20 ตัว ห้ามซ้ำ (ไม่สนตัวพิมพ์) ห้ามคำสงวน (`RESERVED_USERNAMES` = `username_ok()` ในฐานข้อมูล ต้องตรงกัน)
  - ตั้งตอนสมัคร (metadata `username` → trigger `handle_new_user`) · ไม่ผ่าน/ซ้ำ = ปล่อยว่าง สมัครไม่ล้ม
  - บัญชีเก่า / Google ตั้งได้ **ครั้งเดียว** ที่หน้าบัญชี · ลูกค้าเปลี่ยนเองไม่ได้ (กัน 3 ชั้น: API · column grant · trigger `profiles_lock_username`) · แอดมินเปลี่ยนได้
- ลูกค้าแก้เองได้: ชื่อที่แสดง, ชื่อจริง/นามสกุล, เบอร์, วันเกิด, เพศ, LINE ID, Facebook (`https://facebook.com/...` เท่านั้น), รับข่าวสาร, รูปโปรไฟล์
- อีเมล: ลูกค้าเปลี่ยนผ่าน Supabase (`auth.updateUser`) → ลิงก์ยืนยันไปอีเมลใหม่ → trigger `on_auth_user_email_changed` sync เข้า `profiles` + ประวัติ
- รหัสผ่าน: ต้องใส่รหัสเดิม (ตรวจด้วย client ชั่วคราว ไม่ใช้ `db()` ตัวกลาง) · จำกัด 5 ครั้ง/นาที · บัญชี Google ล้วน (`has_password = false`) ไม่มีให้เปลี่ยน
- **ประวัติ (`profile_history`)**: ทุกการแก้ไข (ตนเอง / แอดมิน / ระบบ) เก็บ ช่อง · ค่าเดิม · ค่าใหม่ · คนแก้ · เวลา · รหัสผ่านเก็บแค่ "เปลี่ยนแล้ว" ไม่เก็บค่า
- รูปโปรไฟล์: bucket สาธารณะ `avatars` ≤ 1 MB · path `<user_id>/<uuid>.webp` (API ตรวจว่าเป็นโฟลเดอร์ของผู้เรียก) · หน้าเว็บย่อเป็น 256px WebP ก่อนอัปโหลด · เปลี่ยน/ลบแล้วลบไฟล์เก่า

**API ลูกค้า** (เข้าสู่ระบบ)
| Method | Path | หมายเหตุ |
| --- | --- | --- |
| GET | `/me/profile` | ข้อมูลทั้งหมด + `has_password` |
| PATCH | `/me/profile` | `profileSelfUpdate` (ส่งเฉพาะช่องที่แก้ได้) · ไม่มี username/email |
| POST | `/me/username` | `{ username }` ครั้งเดียว · 409 `username_taken` / `username_locked` |
| POST | `/me/avatar/upload` | `{ content_type }` → signed upload URL |
| POST | `/me/password` | `{ current_password, new_password }` · 401 `wrong_password` |
| POST | `/auth/signup` | สาธารณะ `{ email, password, username, referral_code? }` → API สร้างลิงก์ (admin.generateLink) แล้วส่งอีเมลยืนยันผ่าน Resend/SMTP ของร้านเอง (ไม่ติดเพดานอีเมลของ Supabase) · 409 `username_taken` · อีเมลมีบัญชีแล้ว = ตอบเหมือนสำเร็จแต่ส่งอีเมลแจ้งเจ้าของ · 503 `email_unavailable` ถ้ายังไม่ตั้งค่าอีเมล |
| POST | `/auth/resend` · `/auth/password-reset` | สาธารณะ `{ email }` ตอบ `{ status: "email_sent" }` เหมือนกันทุกกรณี · จำกัด 10 ครั้ง/10 นาทีต่อ IP และ 3 ฉบับ/10 นาทีต่ออีเมล · ลิงก์ชี้ไป `/auth/confirm` ของหน้าเว็บ (verifyOtp token_hash) |
| POST | `/me/delete` | `{ confirm: "ลบบัญชี", password? }` ลบบัญชีเอง · 401 `wrong_password` · 422 `balance_remaining` / `orders_open` / `staff_account` |
| GET | `/me/profile/history` | 20 รายการล่าสุดของตัวเอง |
| GET | `/users/username-available?username=` | สาธารณะ (หน้าสมัคร) จำกัดความถี่ต่อ IP |
| GET | `/orders?kind=app\|game\|font` | แท็บประวัติสั่งซื้อ (`order_ids_by_kind()`) |

**API แอดมิน**: `PATCH /admin/customers/:id` (`profileAdminUpdate` ทุกช่องรวม username/email · `customers.manage`) · `DELETE /admin/customers/:id/avatar` · `GET /admin/customers/:id/history` (`customers.read`) · ตั้งรหัส/ระงับ/ปลดระงับ บันทึกประวัติด้วย · ค้นหาด้วย `@username` ได้

**หน้าเว็บ**: `/register` (ช่องชื่อผู้ใช้ + เช็กว่าง) · `/account` (การ์ดโปรไฟล์ในเมนูซ้าย, ตั้งชื่อผู้ใช้ครั้งเดียว, ฟอร์มข้อมูลบัญชี, ประวัติสั่งซื้อมีแท็บ + แบ่งหน้า) · `/account/settings` "ความปลอดภัย" (รหัสผ่าน · อีเมล · 2FA · ประวัติ) · หลังบ้าน `/admin/customers/[id]` (แก้ทุกช่อง · ลบรูป · ประวัติพร้อมชื่อคนแก้)

**แผนต่อไป**
- ✅ เข้าสู่ระบบด้วยชื่อผู้ใช้ (`POST /auth/login-username`) · จำกัดครั้งด้วย Redis หรือถ้าไม่มี Redis ใช้ตัวนับในฐานข้อมูล `rate_limit_hit()` (migration `20270105002200_rate_limit_fallback.sql`)
- ✅ **ลบบัญชีเอง** (`/account/settings` การ์ดสุดท้าย): แถวโปรไฟล์ลบจริงไม่ได้ (คำสั่งซื้อ/บัญชีการเงินอ้างถึง) จึงล้างข้อมูลส่วนตัว (ชื่อ เบอร์ รูป ชื่อผู้ใช้ ข้อมูลภาษี ของที่ชอบ ประวัติแก้ไข) เปลี่ยนอีเมลเป็น `deleted-<id>@deleted.invalid` และระงับถาวร — อีเมลเดิมสมัครใหม่ได้ · ห้ามลบเมื่อมีเงินในกระเป๋า/คำสั่งซื้อค้าง/เป็นพนักงาน
- ✅ ส่งอีเมลยืนยันอีกครั้ง (หน้าสมัครหลังส่งลิงก์ + หน้าเข้าสู่ระบบเมื่อยังไม่ยืนยัน · `resend-confirmation.tsx`)
- ⬜ หน้าโปรไฟล์สาธารณะ `/u/<username>` (รูป + ชื่อ + รีวิวที่เขียน) — ซ่อนข้อมูลส่วนตัวทั้งหมด
- ⬜ PDPA: ดาวน์โหลดข้อมูลของตัวเอง (JSON) + ขอลบบัญชี (ลบ/ทำให้ไม่ระบุตัวตน แต่เก็บเอกสารการเงินตามกฎหมาย)
- ⬜ แจ้งเตือนทางอีเมลเมื่อรหัสผ่าน/อีเมลถูกเปลี่ยน (ส่งไปอีเมลเดิม) ผ่าน outbox
- ⬜ ผูก/ยกเลิกบัญชี Google · ตั้งรหัสผ่านให้บัญชีที่สมัครด้วย Google
- ⬜ โปรวันเกิด: คูปองอัตโนมัติในเดือนเกิด (ใช้ `birth_date`)
- ⬜ สมุดที่อยู่ (ถ้าเริ่มขายสินค้าที่ต้องจัดส่ง)
- ⬜ เก็บ `profile_history` 2 ปี (เพิ่มใน retention)

---

## 5. แจ้งเตือน Telegram ✅ (ทำพร้อมแอปพรีเมียมระยะ 3)
- ตั้งค่า Telegram ในหลังบ้านสำหรับเหตุงานร้าน เช่น ออเดอร์ สต๊อก และรายงาน ระบบเฝ้าระวังส่งเหตุขัดข้องและการกลับมาปกติผ่านการแจ้งเตือนในบัญชีผู้ดูแล
- **Bot token** กรอกได้จากหลังบ้าน ตรวจสอบกับ Telegram และเก็บแบบเข้ารหัสในข้อมูลส่วนตัว ระบบใช้ `TELEGRAM_BOT_TOKEN` จาก environment เมื่อยังไม่มีค่าที่บันทึก API ตอบกลับเพียงสถานะ
- ส่งแบบเบื้องหลัง: `src/shared/notify/telegram.ts` + คิวตาราง `outbox` เดิม (kind `telegram`, ข้อความอยู่ใน `payload`) · ฐานข้อมูลใส่คิวผ่าน `queue_telegram()` · งาน `outbox` (ทุก 1 นาที, `premium/premium.outbox.ts`) ส่งออก (รวมข้อความที่รอเป็นก้อนเดียว กัน Telegram จำกัด ~20 ข้อความ/นาที)
- API: `GET/PUT /admin/settings/telegram` · `GET/PUT/DELETE /admin/telegram/token` (สถานะ + ชื่อบอต / บันทึกเข้ารหัส / ลบ) · `GET /admin/telegram/chats` (ห้องที่บอตได้รับข้อความล่าสุด) · `POST /admin/telegram/chat { chat_id }` (ส่งข้อความยืนยัน → บันทึก + เปิดแจ้งเตือน) · `POST /admin/telegram/test` (ส่งข้อความทดสอบด้วยชื่อร้าน)
- ✅ **ร้านเช่าตั้งเองได้** การ์ด 3 ขั้นที่ `/admin/settings/telegram` (`telegram-test.tsx`): ใส่โทเคน → ค้นหาห้อง + "ใช้ห้องนี้" → ทดสอบ · โทเคนเก็บต่อฐานข้อมูลร้าน (แยกตามผู้เช่า) และมาก่อน env
- คำขอใบกำกับภาษี + สลิปเติมเงินรอตรวจ + เงินเข้ากระเป๋า: trigger ใน `20261224000000_telegram_tax_topup.sql` (ส่งแค่ยอดเงินและชนิด ไม่ส่งเลขภาษี/ที่อยู่/อีเมลลูกค้า)
- ✅ **ฟีดร้านแบบแชต** (`20270107000000_telegram_alert_feed.sql`) รูปแบบ `[หัวข้อ]` + บรรทัด ชื่อผู้ใช้ `ชื่อ(รหัส 8 ตัว)` / สินค้า / จำนวน / ราคา
  - ขายแล้วทุกชนิด: constraint trigger `orders_telegram_feed` (deferred = ทำงานตอน commit เห็นรายการสินค้าครบ) · key ต่อเหตุการณ์ใน `queue_telegram_once()` กันส่งซ้ำ · ข้ามออเดอร์ทดสอบและออเดอร์ LINE (มีแจ้งของตัวเอง)
    สวิตช์: `on_order_paid` แอปพรีเมียม/สินค้าทั่วไป/สมาชิก · `on_order_game` เกม/มือถือ/บัตร · `on_order_font` · `on_preorder` พรีออเดอร์ใหม่+ส่งของแล้ว · `on_order_issue` จ่ายแล้วแต่ล้มเหลว/คืนเงิน/ยกเลิก
    ข้อความ "ขายแล้ว" เดิมใน `mark_order_paid` ถูกข้ามใน `queue_telegram()` (ย้ายมาฟีดนี้)
  - เติมเงิน/สลิปรอตรวจ: มีชื่อผู้ใช้ ช่องทาง รหัสอ้างอิง (ไม่ส่งหมายเหตุที่ทีมงานพิมพ์)
  - `on_staff_login` ทีมงาน (ไม่ใช่ customer/reseller) ล็อกอิน ← trigger บน `auth.users.last_sign_in_at`
  - `on_site_change` ทีมงานแก้สินค้า/ค่าตั้ง/สิทธิ์/บัญชีลูกค้า ← แจ้งจาก API หลัง route `/admin/*` ที่ไม่ใช่ GET สำเร็จ (`common/router/router.ts` → `shared/notify/site-change.ts`) · ไม่ใช้ trigger บน `audit_logs` เพราะ API เขียนด้วย service role → `actor_id` เป็น null (migration `20270107000100`) · ข้ามงานประจำวัน (ตรวจสลิป ส่งของ รีวิว) และปุ่มตรวจ/ทดสอบ · คน+หมวดเดียวกันใน 10 นาที = ครั้งเดียว · ไม่ส่งค่าที่แก้
  - `on_system` เว็บล่ม/กลับมาปกติ: งาน monitor ส่งตรงไม่ผ่านคิว (`admin/monitor-telegram.ts`) · ฐานข้อมูลล่ม = ใช้ `TELEGRAM_BOT_TOKEN` + `TELEGRAM_ALERT_CHAT_ID` จาก env (ครั้งแรก + ซ้ำทุก 1 ชม. + แจ้งตอนกลับมา · กันซ้ำด้วย Redis ถ้ามี)
  - `on_deploy` อัปเดตเวอร์ชัน: monitor เทียบ `VERCEL_GIT_COMMIT_SHA` กับ `monitor_state.version`
  - ⬜ API ดับทั้งตัว = แจ้งเองไม่ได้ ต้องใช้ตัวเช็ก uptime ภายนอกยิง `GET /api/v1/health/ready`

---

## 5.1 ผู้ช่วย AI และบริการเชื่อมต่อ 🟡

- **มีแล้ว** หน้าเลขาส่วนตัวเลือกคู่มือร้าน, Gemini หรือ Ollama ได้ คู่มือร้านตอบจาก FAQ โดยไม่ต้องใช้โมเดล การให้ลูกค้าใช้ AI แยกเปิดปิดได้จากหลังบ้าน
- **รายงานหลังบ้าน** `POST /admin/secretary/chat` อ่านสถานะออเดอร์และสต็อกตามสิทธิ์ ตอบชื่อช่วงเวลาสำหรับรายงานยอดขายโดยไม่ส่งตัวเลขให้โมเดล `POST /admin/secretary/financial` ต้องยืนยัน (super admin ต้องผ่าน 2FA) รองรับวันนี้ เมื่อวาน 7 วัน และเดือนนี้ ดูสัญญา API ใน `src/modules/secretary/README.md`
- **ขั้นแรก** จัดหน้าเชื่อมต่อให้เห็นสถานะและปุ่มทดสอบของแต่ละบริการ แยก Telegram ซึ่งใช้ส่งแจ้งเตือนออกจาก AI ซึ่งใช้ตอบคำถาม
- **โหมดไม่ใช้ AI** ตั้งเป็นค่าเริ่มต้นสำหรับร้านใหม่ ใช้คู่มือและ FAQ ต่อได้ และใช้เป็นทางสำรองเมื่อโมเดลล่มหรือโควตาหมด
- **Ollama ในเครื่อง** ใช้โมเดลที่รันบนเครื่องของร้านโดยไม่ต้องมี API key สำหรับ local inference วัดความเร็วและคุณภาพภาษาไทยกับคำถามจริงก่อนเปิดใช้ [เอกสาร Ollama](https://docs.ollama.com/api/introduction)
- **Gemini แบบ Free Tier** ตรวจรุ่นที่รองรับ โควตา และเงื่อนไขการใช้ข้อมูลของโครงการก่อนเปิดให้ลูกค้าใช้ [ราคา Gemini API](https://ai.google.dev/gemini-api/docs/pricing)
- **ผู้ให้บริการรายถัดไป** ทดลอง Groq เป็นตัวเลือกเสริมผ่านตัวเชื่อมแยก ตรวจสิทธิ์ใช้แผนฟรี รุ่นที่เปิดได้ และเพดานบัญชีก่อนเปิดตัว [ข้อจำกัด Groq](https://console.groq.com/docs/rate-limits)
- ✅ **ก่อนเปิด AI ให้ลูกค้า** (ทำแล้ว · migration 20270104000000 · `secretary-quota.ts`): เพดานต่อบัญชี (ค่าเริ่มต้น 10 ครั้ง/วัน) และต่อร้าน (200 ครั้ง/วัน) นับเฉพาะครั้งที่ส่งให้โมเดล ไม่เก็บข้อความ · ครบแล้วตอบจากคู่มือพร้อมบอกเหตุผล · โมเดลล่มคืนโควตา · หน้าเลขาแสดงยอดใช้วันนี้และจำนวนที่เหลือ · เลือก Gemini ต้องยืนยันค่าใช้จ่ายก่อน (`paid_confirmed`) · โหมดคู่มือ (ไม่ใช้ AI) ยังเป็นค่าเริ่มต้น
  ยังไม่ได้ทำ: หน้าเชื่อมต่อรวมสถานะทุกบริการ (ขั้นแรก), Groq, ทดสอบกับ Gemini/Ollama จริง
- **MCP ในอนาคต** เริ่มจากอ่านคู่มือร้านและข้อมูลตามสิทธิ์ งานแก้ราคา การชำระเงิน หรือการเปลี่ยนข้อมูลหลังบ้านให้มีขั้นตอนยืนยันจากผู้มีสิทธิ์

## 6. ระบบรูปภาพ (บีบอัดอัตโนมัติ) 🟡
- ตอนนี้: หน้าเว็บย่อ/แปลงเป็น WebP ก่อนอัปโหลด (`varinzxify-client/src/lib/image-compress.ts`)
- อนาคต ⬜: worker ฝั่ง API สร้าง **AVIF + WebP + thumbnail** หลายขนาด (ตาราง `image_variants`: path, width, format, bytes) และหน้าเว็บใช้ `<picture>`
- เป้าหมาย: รูปสินค้า ≤ 100 KB (WebP) / ≤ 60 KB (AVIF) / thumbnail ≤ 15 KB โดยข้อความบนรูปยังอ่านชัด
- API ⬜: `POST /admin/images/reprocess` (สร้างไฟล์ย่อยใหม่ทั้งหมด) · `GET /admin/images/stats` (พื้นที่ก่อน/หลังบีบอัด)

---

## 7. ความปลอดภัย (Security) — เช็กลิสต์ทุกงาน
| เรื่อง | สถานะ | วิธี |
| --- | --- | --- |
| ตรวจสิทธิ์ทุกหน้าที่ต้องเข้าระบบ | ✅ | หน้าเว็บ `requireActor/requireStaff` + API `requireActor/requirePermission` |
| IDOR / ข้อมูลข้ามบัญชี | ✅ | ทุก query กรอง `user_id = ผู้เรียก` · ของคนอื่นตอบ 404 · RLS ในฐานข้อมูล |
| Injection | ✅ | ใช้ query builder/RPC พารามิเตอร์ ไม่ต่อ SQL เอง · zod ตรวจทุก input |
| XSS | ✅ | React escape ให้ · อีเมลใช้ `escapeHtml` · ห้าม `dangerouslySetInnerHTML` กับข้อมูลผู้ใช้ · CSP ใน next.config.ts |
| CSRF | ✅ | Server Actions ของ Next ตรวจ Origin · API ใช้ Bearer token (ไม่ใช้ cookie ข้ามโดเมน) |
| ความลับไม่หลุดไปหน้าเว็บ | ✅ | `check-boundaries.mjs` กัน import โค้ด API · คีย์ลับอยู่ใน env ฝั่ง API · ค่าตั้งลับ (`tax`, `slip_verify`, `telegram`) `is_public = false` |
| ไม่เก็บข้อมูลสำคัญใน localStorage | ✅ | ใช้แค่ค่าที่ไม่สำคัญ (เอฟเฟกต์ที่เลือก, ปิดประกาศ, ระดับเสียง) · token อยู่ใน cookie httpOnly ของ Supabase |
| Rate limit | ✅ | `rate: 'write'` ที่ route และ `rateLimit()` ใน service |
| ตรวจไฟล์อัปโหลด | ✅ | จำกัด MIME/ขนาด · signed upload URL ต่อผู้ใช้ |

งานใหม่ทุกงานต้องผ่านเช็กลิสต์นี้ และมีเทสต์อย่างน้อย 1 กรณี "คนอื่นเรียกแล้วได้ 404/403"

---

## 8. ความเร็วและรองรับผู้ใช้จำนวนมาก
| รายการ | เป้าหมาย | สถานะ |
| --- | --- | --- |
| โหลดหน้าหลัก / LCP | 1–2 วินาที / ≤ 2.5 วินาที | 🟡 วัดด้วย Lighthouse ก่อนขึ้นจริง |
| INP / CLS | ≤ 200 ms / ≤ 0.1 | 🟡 |
| API อ่านทั่วไป | p95 ≤ 300 ms | 🟡 มี cache Redis (`shared/cache`) |
| เปลี่ยนหน้า | ไม่โหลดใหม่ทั้งเว็บ | ✅ Next App Router + แถบโหลด |
| บีบอัดรูป / Telegram / PDF / อีเมล | ทำเบื้องหลัง | 🟡 Telegram ผ่านคิว outbox แล้ว · อีเมลยังส่งตรงตอนทำรายการ (ส่งไม่ได้ = แค่ลง log ไม่ทำให้รายการล้ม) · PDF ยังไม่มี |
| กันขายซ้ำ / ตัดเงินซ้ำ | ล็อกแถวในฐานข้อมูล + idempotency key | ✅ `place_order`, `wallet_apply`, `approve_tax_request` |
| ผู้ใช้พร้อมกัน | ทดสอบ 100 / 500 / 1,000 / 5,000 | ⬜ เขียนสคริปต์ k6 ใน `varinzxify-api/load/` |
| ระบบล่ม | Monitoring + Recovery | ✅ `/health/ready` ตรวจฐานข้อมูลและคิว · Cron `monitor` ตรวจเวลาตอบกลับหน้าร้านและแจ้งในเว็บเฉพาะ superadmin/admin · ลองระบายคิวค้างหรืออุ่นแคชสาธารณะโดยเว้นระยะ · ดูผลที่ `/admin/system` · กรณีโฮสต์หรือฐานข้อมูลหยุดตอบ ต้องเชื่อมตัวตรวจภายนอกและกำหนดผู้รับให้เป็นผู้ดูแล |
| ฐานข้อมูล | Backup + ทดสอบ Restore | ⬜ ใช้ backup ของ Supabase + ซ้อม restore เดือนละครั้ง |

---

## 9. API สำหรับพาร์ทเนอร์ / ระบบภายนอก ⬜
ตอนนี้ endpoint สาธารณะ (สินค้า, ช่องทาง) เรียกได้เลย ส่วนที่ต้องเข้าระบบใช้ token ของผู้ใช้
อนาคต: ตาราง `api_keys` (hash ของคีย์, ชื่อ, scopes เช่น `catalog:read`, `orders:create`, rate limit, last_used_at)
- ส่ง `X-Api-Key` · ตรวจใน `common/guards/api-key.guard.ts` · หลังบ้าน `/admin/api-keys` (สร้าง/ปิด/ดูการใช้งาน)
- เว็บอื่นเรียกได้ตาม scope เท่านั้น และทุกการเรียกบันทึกใน audit log

### แผนละเอียด (อัปเดต 2026-12-16 · ยังไม่ทำ)
สัญญา API รุ่นแรก `/partner/v1` (ใช้ระบบสินค้า/คำสั่งซื้อ/กระเป๋าเดิม ห้ามสร้างตะกร้าหรือชำระเงินซ้ำ):

| Endpoint | scope | หน้าที่ |
| --- | --- | --- |
| `GET /partner/v1/products` | `catalog:read` | สินค้าทุกช่องทางที่เปิดขาย |
| `GET /partner/v1/packages?product=` | `catalog:read` | แพ็กเกจ + ราคาขายส่ง (คำนวณฝั่ง API เท่านั้น) |
| `GET /partner/v1/balance` | `wallet:read` | ยอดกระเป๋าของเจ้าของคีย์ |
| `POST /partner/v1/orders` | `orders:create` | สั่งซื้อ ตัดกระเป๋า · ต้องส่ง `Idempotency-Key` (UUID) ส่งซ้ำได้ผลเดิม |
| `GET /partner/v1/orders/{id}` | `orders:read` | สถานะ + ผลส่งมอบ (เฉพาะคำสั่งซื้อของคีย์นั้น) |
| `POST /partner/v1/webhooks` | `webhooks:manage` | ตั้ง URL รับแจ้งผล (https เท่านั้น) |

- คีย์: เก็บ hash เท่านั้น แสดงคีย์เต็มครั้งเดียวตอนสร้าง · ผูกกับบัญชีผู้ใช้ (ใช้กระเป๋าของบัญชีนั้น) · ปิดคีย์ได้ทันที
- กันตัดเงินซ้ำ: ตาราง `partner_requests (key_id, request_hash)` unique + ผูก `order_id` ใน transaction เดียวกับคำสั่งซื้อ
- webhook: ตาราง `partner_events` เป็นคิว (ลองใหม่สูงสุด 8 ครั้ง ถอยเวลาเพิ่มขึ้น) · ลงลายเซ็น `X-Signature: HMAC-SHA256(body)`
- จำกัดคำขอต่อคีย์ (rate-limit.guard เดิม) + บันทึก `partner_audit` ทุกครั้ง (ไม่เก็บ body)
- ร่าง migration อยู่ในเครื่องที่ `.local-data/partner-api-draft.sql` (ยังไม่เข้าระบบ)

**เว็บเช่า** (ต่อยอด `modules/rental/`): ผู้เช่าตั้งชื่อร้าน โลโก้ ธีม โดเมน ราคาขาย และช่องทางเอง · แพ็กเกจเช่ากำหนดวันหมดอายุ พื้นที่รูป และโควตา AI ต่อร้าน · ค่าเริ่มต้นให้ผู้เช่าใช้บัญชี wePAY/LINE ของตัวเอง หรือซื้อผ่าน `/partner/v1` ของร้านหลัก

---

## 10. ลำดับงานที่แนะนำ (อัปเดต 2026-12-11)

ทำจากบนลงล่าง งานในระยะเดียวกันสลับลำดับได้ · ✅ ทำแล้ว · 🟡 มีบางส่วน · ⬜ ยังไม่ทำ

**ทำแล้ว:** ✅ ใบกำกับภาษีระยะ 1 · ✅ Telegram + outbox (ตั้งโทเคนจากหลังบ้านได้แล้ว) · ✅ Music Studio · ✅ ตะกร้าแบบลิ้นชัก · ✅ ศูนย์จัดการหน้าร้าน · ✅ ศูนย์คู่มือ (`/admin/help` + `/help` + พาไปดู + บทความของร้าน)

### ระยะใกล้ (1–2 สัปดาห์): ให้พร้อมเปิดขายจริง
| # | งาน | ทำไม | หัวข้อ |
| --- | --- | --- | --- |
| 1 | ⬜ ย้ายจาก PGlite (ตัวจำลอง) ไป Supabase จริง + สำรองข้อมูล (PITR) | ข้อมูลจริงต้องไม่หายเมื่อเครื่องดับ | README «ก่อนเปิดขายจริง» |
| 2 | ✅ ทดสอบซื้อจริงครบวงจร (e2e): สมัคร → ใส่ตะกร้า → จ่าย (สลิป/กระเป๋า) → แอดมินอนุมัติ → ได้ของ → เคลม · ต่อไป: เพิ่มเคสเติมเกม, PromptPay, คูปอง | กันบัคที่ลูกค้าเจอก่อนเรา | `npm run e2e:flow` (`varinzxify-client/e2e-flow/`) |
| 3 | ✅ monitoring + แจ้งเตือนเมื่อ API ล่ม (ส่ง Telegram) · เหลือ: สมัครตัวเช็ก uptime ภายนอก (ทำในหน้า `/admin/system`) | รู้ปัญหาก่อนลูกค้าทัก | §8, `admin/system-monitor.ts` |
| 3.1 | ✅ หน้าแจ้งเคลมแสดงเฉพาะรายการที่ยังอยู่ในประกัน พร้อมวัน «เคลมได้ถึง» (API ส่ง `warranty_days` ใน ORDER_VIEW · สูตรใน `lib/warranty.ts` = `support.service.ts`) · มี e2e ตรวจ | ลูกค้าไม่เลือกรายการที่เคลมไม่ได้ | `support/page.tsx`, `lib/warranty.ts` |
| 4 | ✅ ศูนย์คู่มือ (แอดมิน `/admin/help` + ลูกค้า `/help`) · ปุ่ม «พาไปดู» ไฮไลต์ปุ่มบนหน้าจริงแทนภาพหน้าจอ · ร้านเขียนบทความเองที่ `/admin/help/articles` · เหลือ: เพิ่ม `data-guide`/target ให้หน้าอื่นทีละหน้า | พนักงานใหม่และลูกค้าใช้งานได้เอง | `src/modules/help/README.md`, `varinzxify-client/src/content/guides/` |

### ระยะกลาง (1–2 เดือน): ลดงานแอดมิน + เพิ่มยอดขาย
| # | งาน | ทำไม | หัวข้อ |
| --- | --- | --- | --- |
| 5 | ✅ หน้าร้านใช้ง่าย รอบ 2 · ✅ เส้นทางจ่ายเงิน: แถบขั้นตอน 4 ขั้น, ไม่เลือกกระเป๋าที่ยอดไม่พอ + ปุ่มเติมเงิน, ช่องยอมรับเงื่อนไขติดปุ่มยืนยัน, หน้าโอน 3 ขั้น + ปุ่มเลือกสลิปภาษาไทยพร้อมรูปตัวอย่าง, มือถือเหลือปุ่มตะกร้าปุ่มเดียว · ✅ หน้าสินค้า: รีวิวสินค้านั้น + คำถามที่พบบ่อยใต้ปุ่มซื้อ, กดดาวเลื่อนไปรีวิว, รูปค้างตอนเลื่อน · ✅ หน้าบัญชี: ประวัติสั่งซื้อขึ้นก่อนฟอร์มโปรไฟล์ + ลิงก์ชวนเพื่อนเต็มพร้อมปุ่มคัดลอก | ลูกค้าซื้อจบเร็วขึ้น ทักถามน้อยลง | — |
| 6 | ✅ ใบกำกับภาษีระยะ 2 (PDF จริงแนบอีเมล + ดาวน์โหลด PDF ต้นฉบับ + ลองใหม่ 3 ครั้งแล้วแจ้งแอดมิน) | ไม่ต้องทำเอกสารมือ | §2 |
| 7 | 🟡 เติมเกม wePAY ระยะ 2: ✅ งานค้างตรวจแจ้งทีมงาน + Telegram, ✅ ยอด wePAY ต่ำแจ้งเตือน, ✅ รายงานกำไรรายวัน (บัตร/มือถือ/ซิงก์ราคาทำไว้แล้ว) · ⬜ ดึงเงินคืนเติมผิดเบอร์, PromptPay, ผู้ให้บริการสำรอง | ขยายบริการ | §2.5 |
| 8 | ✅ ผู้ช่วย AI: โหมดไม่ใช้ AI เป็นค่าเริ่มต้น + เพดานโควตาต่อบัญชีและต่อร้าน (ต่อวัน) + สลับกลับคู่มือเมื่อโควตาหมด/โมเดลล่ม + ยืนยันค่าใช้จ่ายก่อนเปิด Gemini | ตอบลูกค้า 24 ชม. โดยไม่เสียเงินเกิน | §5.1 |
| 9 | ⬜ รูปภาพ AVIF/WebP/thumbnail ฝั่ง API | หน้าเว็บโหลดเร็วขึ้นบนมือถือ | §6 |
| 10 | 🟡 บัญชีผู้ใช้ v2: PDPA (ดาวน์โหลด/ลบข้อมูลของตัวเอง) | ทำตามกฎหมาย | §4.5 |

### ระยะไกล (3 เดือนขึ้นไป): ขยายธุรกิจ
| # | งาน | ทำไม | หัวข้อ |
| --- | --- | --- | --- |
| 11 | ⬜ API key พาร์ทเนอร์ (`/admin/api-keys`) | ให้ตัวแทน/เว็บอื่นขายสินค้าร้านเรา | §9 |
| 12 | ⬜ Magic Decoration Studio | ร้านดูมีชีวิต ตามเทศกาล | §3 |
| 13 | ⬜ ทดสอบโหลด (คนเข้าพร้อมกันจำนวนมาก) + Redis managed | รองรับช่วงโปรแรง ๆ | §8 |
| 14 | ⬜ MCP สำหรับผู้ช่วย AI (อ่านอย่างเดียวก่อน งานแก้ไขต้องมีคนยืนยัน) | ให้ AI ช่วยงานหลังบ้านอย่างปลอดภัย | §5.1 |
| 15 | ⬜ เว็บหลายร้าน (เช่าเว็บ) ใช้เพดานพื้นที่ `SITE_STORAGE_LIMIT_MB` ที่มีแล้ว | รายได้ใหม่จากการให้เช่าระบบ | §1 พื้นที่เก็บข้อมูล |
