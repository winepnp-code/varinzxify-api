# แผนระบบและ API ในอนาคต (ROADMAP)

> เอกสารนี้เขียนให้เจ้าของร้านและ AI อ่าน **ก่อนเริ่มงานระบบใหม่ทุกครั้ง ให้อ่านหัวข้อของระบบนั้นก่อน**
> แล้วทำตามสัญญา API ที่เขียนไว้ ถ้าต้องเปลี่ยนสัญญา ให้แก้เอกสารนี้ในงานเดียวกัน
> อัปเดตล่าสุด: 2026-12-09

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
| กระเป๋าเงิน (สลิป + PromptPay/TrueMoney อัตโนมัติ) | ✅ | wallet | `/wallet` |
| เติมเกมผ่าน wePAY (ช่องทางแยก) | ✅ ระยะ 1 | game-topup, orders/game-delivery.ts | `/game-topup/...` — ดูหัวข้อ 2.5 และ `src/modules/game-topup/README.md` |
| รับรหัสยืนยันจากอีเมล (code.<โดเมน>) | ✅ ระยะ 1 | mail-codes | `/mail-codes` — ดูหัวข้อ 2.6 และ `src/modules/mail-codes/README.md` |
| ใบกำกับภาษีจากการเติมเงิน | ✅ ระยะที่ 1 | invoices | `/tax/...` — ดูหัวข้อ 2 |
| เอฟเฟกต์เทศกาล (หิมะ ซากุระ ฯลฯ) + ตัวโหลด/ปุ่ม | 🟡 | settings (`effects`, `ui`) | ยังไม่มีเอฟเฟกต์จิ้มจอ/ลายเส้นลอย — ดูหัวข้อ 3 |
| เลขาส่วนตัว | ✅ | secretary | `/admin/secretary` |
| แจ้งเตือนในเว็บ / อีเมล | 🟡 | notifications, shared/mail, shared/notify | อีเมลถึงลูกค้าส่งผ่าน Resend หรือ SMTP (เช่น Gmail) ตาม env ฝั่ง API (`shared/mail/email.service.ts` → `deliver()`) · สถานะ/ส่งทดสอบ `GET /admin/email` · `POST /admin/email/test` (การ์ดในหน้าตั้งค่าระบบ) · Telegram ใช้ได้แล้ว (`shared/notify/telegram.ts`, คิว outbox) ดูหัวข้อ 5 |
| แอปพรีเมียม (สต๊อกรายจอ) | ✅ ระยะ 1–3 | premium | `/premium/...` — ดู `src/modules/premium/README.md` |
| ไอคอน / โลโก้แอปของสินค้า | ✅ | products (`products.icon`) | เลือกที่หน้าแก้สินค้า (ไอคอนเส้น หรือโลโก้แอป `brand:<ชื่อ>`) · หน้าเว็บแสดง รูปที่อัปโหลด → โลโก้ → ไอคอนหมวด · หน้าเว็บไม่ใช้อิโมจิ (ยกเว้นข้อความ Telegram/อีเมล) |
| พื้นที่เก็บข้อมูล + เพดานสำหรับเว็บเช่า | ✅ | admin (`storage.service.ts`) | `GET /admin/storage` (หน้า `/admin/storage`) · DB `storage_usage()` · เพดานจาก env `SITE_STORAGE_LIMIT_MB` (ผู้เช่าแก้ไม่ได้) · เต็ม = อัปโหลดรูปร้าน 422 `storage_full` แต่สลิปลูกค้ายังได้ · ≥ 80% = งานค้างใน Dashboard + Telegram วันละครั้ง (`on_storage`) |
| ลบสลิป/ประวัติเก่าอัตโนมัติ | ✅ | admin (`retention.service.ts`) | งาน cron `cleanup` ตี 3:30 · ค่าตั้ง `retention` (เปิด/ปิด · วันเก็บสลิป ≥30 · ประวัติทีมงาน ≥90 · บันทึกอื่น ≥7) · ลบเฉพาะไฟล์รูปสลิปที่ตรวจแล้ว (แถวการเงินเก็บครบ + `file_deleted_at`) · สลิปเติมเงินที่ขอใบกำกับภาษีไม่ลบ · `GET /admin/retention` · `POST /admin/retention/run` |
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

### ระยะที่ 2 ⬜ PDF ฝั่งเซิร์ฟเวอร์ + Telegram
- สร้าง PDF จริงด้วย `pdf-lib` + `@pdf-lib/fontkit` + ฟอนต์ไทย (เช่น Sarabun, OFL) เก็บใน bucket ส่วนตัว `tax-invoices/<user>/<invoice_no>.pdf`
- งานเบื้องหลัง `jobs.tax_invoice_pdf`: approved → `generating` → สร้างไฟล์ → แนบอีเมล → `emailed` (ล้มเหลว = ลองใหม่ 3 ครั้ง แล้วแจ้งแอดมิน)
- API ใหม่: `GET /tax/invoices/:id/pdf` → signed URL อายุ 5 นาที (เจ้าของเท่านั้น)
- แจ้งเจ้าของร้านเมื่อมีคำขอใหม่ผ่าน Telegram (หัวข้อ 5)
- ใบลดหนี้/ยกเลิกใบ: `POST /admin/tax/invoices/:id/void { reason }` → `voided_at` + ออกใบแทน (ห้ามลบใบที่ออกแล้ว)

---

## 2.5 เติมเกมผ่าน wePAY (ช่องทางแยก)

รายละเอียด API/สถานะ/ความปลอดภัย/วิธีตั้งค่า: `src/modules/game-topup/README.md`

### ระยะที่ 1 ✅ (ทำแล้ว)
- เติมเกม (`gtopup`) จ่ายด้วยยอดเงินในกระเป๋า → ส่ง wePAY → webhook ยืนยันซ้ำด้วย `get_output` → สำเร็จ/คืนเงินอัตโนมัติ
- หน้าร้าน `/games` (รายชื่อเกม), `/games/[slug]` (แพ็กเกจ + UID + ยืนยัน), `/games/orders/[id]` (สถานะอัปเดตเอง)
- ตั้งค่าเชื่อม wePAY (ชื่อผู้ใช้/รหัสผ่าน/IP เซิร์ฟเวอร์) เองในหลังบ้าน → บันทึกแล้วล็อก ปลดล็อกได้เฉพาะ super_admin (พิมพ์ยืนยัน + แจ้งเตือน + audit) · เทียบ IP ขาออกตอนนี้กับที่ลงทะเบียน
- หลังบ้าน `/admin/game-topup` (สถานะเชื่อม, ยอดเงิน wePAY, นำเข้าเกม + % กำไร), `/admin/game-delivery` (ลองใหม่/ยืนยัน/คืนเงิน)
- cron `deliver-game` ทุกนาที · บันทึก webhook ทุกครั้งใน `provider_callbacks`

### ระยะที่ 2 ⬜
- **บัตรเงินสด/บัตรเกม (`cashcard`)**: wePAY ส่งรหัสบัตรมาใน `sms` → เข้ารหัสเก็บแบบเดียวกับสต๊อก (`inventory` + `INVENTORY_ENCRYPTION_KEY`) แล้วแสดงในหน้าคำสั่งซื้อ
  ต้องเพิ่ม: `provider_sku` = `wepay.cashcard.<รหัส>.<ราคา>`, `pay_to_ref1 = 0000000000`, ช่องเก็บรหัสที่ได้ต่อ order_item
- **เติมเงินมือถือ (`mtopup`)** + ดึงเงินคืนเมื่อเติมผิดเบอร์ (`mtopup_refund_api.php` ภายใน 2 วัน)
- แจ้งเจ้าของร้านทาง Telegram เมื่อ: งานค้างตรวจ, ยอดเงิน wePAY ต่ำกว่าที่ตั้ง (งาน cron ใหม่ `wepay-balance`)
- รายงานกำไร/ต้นทุนเติมเกมรายวัน (cost_satang ของ order_items มีอยู่แล้ว)
- จ่ายด้วยช่องทางอื่นนอกจากกระเป๋า (PromptPay อัตโนมัติ) → `place_order` ยังบังคับ wallet สำหรับเติมเกม
- ผู้ให้บริการสำรอง: เพิ่ม object ใหม่ใน `game-topup/game-provider.ts` + รูปแบบ provider_sku ใหม่ แล้วเลือกใน `pickProvider()`
- ซิงก์แพ็กเกจ/ราคาอัตโนมัติวันละครั้ง (ตอนนี้แอดมินกด "อัปเดตราคา/แพ็กเกจ" เอง)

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
  - เป็นข้อความ (regex `^[a-z0-9-]{1,30}# แผนระบบและ API ในอนาคต (ROADMAP)

> เอกสารนี้เขียนให้เจ้าของร้านและ AI อ่าน **ก่อนเริ่มงานระบบใหม่ทุกครั้ง ให้อ่านหัวข้อของระบบนั้นก่อน**
> แล้วทำตามสัญญา API ที่เขียนไว้ ถ้าต้องเปลี่ยนสัญญา ให้แก้เอกสารนี้ในงานเดียวกัน
> อัปเดตล่าสุด: 2026-12-09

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
| กระเป๋าเงิน (สลิป + PromptPay/TrueMoney อัตโนมัติ) | ✅ | wallet | `/wallet` |
| เติมเกมผ่าน wePAY (ช่องทางแยก) | ✅ ระยะ 1 | game-topup, orders/game-delivery.ts | `/game-topup/...` — ดูหัวข้อ 2.5 และ `src/modules/game-topup/README.md` |
| รับรหัสยืนยันจากอีเมล (code.<โดเมน>) | ✅ ระยะ 1 | mail-codes | `/mail-codes` — ดูหัวข้อ 2.6 และ `src/modules/mail-codes/README.md` |
| ใบกำกับภาษีจากการเติมเงิน | ✅ ระยะที่ 1 | invoices | `/tax/...` — ดูหัวข้อ 2 |
| เอฟเฟกต์เทศกาล (หิมะ ซากุระ ฯลฯ) + ตัวโหลด/ปุ่ม | 🟡 | settings (`effects`, `ui`) | ยังไม่มีเอฟเฟกต์จิ้มจอ/ลายเส้นลอย — ดูหัวข้อ 3 |
| เลขาส่วนตัว | ✅ | secretary | `/admin/secretary` |
| แจ้งเตือนในเว็บ / อีเมล | 🟡 | notifications, shared/mail, shared/notify | อีเมลถึงลูกค้าส่งผ่าน Resend หรือ SMTP (เช่น Gmail) ตาม env ฝั่ง API (`shared/mail/email.service.ts` → `deliver()`) · สถานะ/ส่งทดสอบ `GET /admin/email` · `POST /admin/email/test` (การ์ดในหน้าตั้งค่าระบบ) · Telegram ใช้ได้แล้ว (`shared/notify/telegram.ts`, คิว outbox) ดูหัวข้อ 5 |
| แอปพรีเมียม (สต๊อกรายจอ) | ✅ ระยะ 1–3 | premium | `/premium/...` — ดู `src/modules/premium/README.md` |
| ไอคอน / โลโก้แอปของสินค้า | ✅ | products (`products.icon`) | เลือกที่หน้าแก้สินค้า (ไอคอนเส้น หรือโลโก้แอป `brand:<ชื่อ>`) · หน้าเว็บแสดง รูปที่อัปโหลด → โลโก้ → ไอคอนหมวด · หน้าเว็บไม่ใช้อิโมจิ (ยกเว้นข้อความ Telegram/อีเมล) |
| พื้นที่เก็บข้อมูล + เพดานสำหรับเว็บเช่า | ✅ | admin (`storage.service.ts`) | `GET /admin/storage` (หน้า `/admin/storage`) · DB `storage_usage()` · เพดานจาก env `SITE_STORAGE_LIMIT_MB` (ผู้เช่าแก้ไม่ได้) · เต็ม = อัปโหลดรูปร้าน 422 `storage_full` แต่สลิปลูกค้ายังได้ · ≥ 80% = งานค้างใน Dashboard + Telegram วันละครั้ง (`on_storage`) |
| ลบสลิป/ประวัติเก่าอัตโนมัติ | ✅ | admin (`retention.service.ts`) | งาน cron `cleanup` ตี 3:30 · ค่าตั้ง `retention` (เปิด/ปิด · วันเก็บสลิป ≥30 · ประวัติทีมงาน ≥90 · บันทึกอื่น ≥7) · ลบเฉพาะไฟล์รูปสลิปที่ตรวจแล้ว (แถวการเงินเก็บครบ + `file_deleted_at`) · สลิปเติมเงินที่ขอใบกำกับภาษีไม่ลบ · `GET /admin/retention` · `POST /admin/retention/run` |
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

### ระยะที่ 2 ⬜ PDF ฝั่งเซิร์ฟเวอร์ + Telegram
- สร้าง PDF จริงด้วย `pdf-lib` + `@pdf-lib/fontkit` + ฟอนต์ไทย (เช่น Sarabun, OFL) เก็บใน bucket ส่วนตัว `tax-invoices/<user>/<invoice_no>.pdf`
- งานเบื้องหลัง `jobs.tax_invoice_pdf`: approved → `generating` → สร้างไฟล์ → แนบอีเมล → `emailed` (ล้มเหลว = ลองใหม่ 3 ครั้ง แล้วแจ้งแอดมิน)
- API ใหม่: `GET /tax/invoices/:id/pdf` → signed URL อายุ 5 นาที (เจ้าของเท่านั้น)
- แจ้งเจ้าของร้านเมื่อมีคำขอใหม่ผ่าน Telegram (หัวข้อ 5)
- ใบลดหนี้/ยกเลิกใบ: `POST /admin/tax/invoices/:id/void { reason }` → `voided_at` + ออกใบแทน (ห้ามลบใบที่ออกแล้ว)

---

## 2.5 เติมเกมผ่าน wePAY (ช่องทางแยก)

รายละเอียด API/สถานะ/ความปลอดภัย/วิธีตั้งค่า: `src/modules/game-topup/README.md`

### ระยะที่ 1 ✅ (ทำแล้ว)
- เติมเกม (`gtopup`) จ่ายด้วยยอดเงินในกระเป๋า → ส่ง wePAY → webhook ยืนยันซ้ำด้วย `get_output` → สำเร็จ/คืนเงินอัตโนมัติ
- หน้าร้าน `/games` (รายชื่อเกม), `/games/[slug]` (แพ็กเกจ + UID + ยืนยัน), `/games/orders/[id]` (สถานะอัปเดตเอง)
- ตั้งค่าเชื่อม wePAY (ชื่อผู้ใช้/รหัสผ่าน/IP เซิร์ฟเวอร์) เองในหลังบ้าน → บันทึกแล้วล็อก ปลดล็อกได้เฉพาะ super_admin (พิมพ์ยืนยัน + แจ้งเตือน + audit) · เทียบ IP ขาออกตอนนี้กับที่ลงทะเบียน
- หลังบ้าน `/admin/game-topup` (สถานะเชื่อม, ยอดเงิน wePAY, นำเข้าเกม + % กำไร), `/admin/game-delivery` (ลองใหม่/ยืนยัน/คืนเงิน)
- cron `deliver-game` ทุกนาที · บันทึก webhook ทุกครั้งใน `provider_callbacks`

### ระยะที่ 2 ⬜
- **บัตรเงินสด/บัตรเกม (`cashcard`)**: wePAY ส่งรหัสบัตรมาใน `sms` → เข้ารหัสเก็บแบบเดียวกับสต๊อก (`inventory` + `INVENTORY_ENCRYPTION_KEY`) แล้วแสดงในหน้าคำสั่งซื้อ
  ต้องเพิ่ม: `provider_sku` = `wepay.cashcard.<รหัส>.<ราคา>`, `pay_to_ref1 = 0000000000`, ช่องเก็บรหัสที่ได้ต่อ order_item
- **เติมเงินมือถือ (`mtopup`)** + ดึงเงินคืนเมื่อเติมผิดเบอร์ (`mtopup_refund_api.php` ภายใน 2 วัน)
- แจ้งเจ้าของร้านทาง Telegram เมื่อ: งานค้างตรวจ, ยอดเงิน wePAY ต่ำกว่าที่ตั้ง (งาน cron ใหม่ `wepay-balance`)
- รายงานกำไร/ต้นทุนเติมเกมรายวัน (cost_satang ของ order_items มีอยู่แล้ว)
- จ่ายด้วยช่องทางอื่นนอกจากกระเป๋า (PromptPay อัตโนมัติ) → `place_order` ยังบังคับ wallet สำหรับเติมเกม
- ผู้ให้บริการสำรอง: เพิ่ม object ใหม่ใน `game-topup/game-provider.ts` + รูปแบบ provider_sku ใหม่ แล้วเลือกใน `pickProvider()`
- ซิงก์แพ็กเกจ/ราคาอัตโนมัติวันละครั้ง (ตอนนี้แอดมินกด "อัปเดตราคา/แพ็กเกจ" เอง)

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
) → เพิ่มแบบใหม่ที่หน้าเว็บได้โดยไม่แก้ API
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

## 5. แจ้งเตือน Telegram ✅ (ทำพร้อมแอปพรีเมียมระยะ 3)
- ตั้งค่าในหลังบ้าน (key `telegram`, **private**): `{ enabled, chat_id, on_order_paid, on_low_stock, on_claim, on_delivery_failed, on_paid_no_stock, on_report, on_tax_request, on_topup }`
- **Bot token เก็บใน env `TELEGRAM_BOT_TOKEN` ฝั่ง API เท่านั้น** ห้ามส่งไปหน้าเว็บ/ฐานข้อมูลที่หน้าร้านอ่านได้
- ส่งแบบเบื้องหลัง: `src/shared/notify/telegram.ts` + คิวตาราง `outbox` เดิม (kind `telegram`, ข้อความอยู่ใน `payload`) · ฐานข้อมูลใส่คิวผ่าน `queue_telegram()` · งาน `outbox` (ทุก 1 นาที, `premium/premium.outbox.ts`) ส่งออก (รวมข้อความที่รอเป็นก้อนเดียว กัน Telegram จำกัด ~20 ข้อความ/นาที)
- API: `GET/PUT /admin/settings/telegram` · `POST /admin/telegram/test` (ส่งข้อความทดสอบ)
- คำขอใบกำกับภาษี + สลิปเติมเงินรอตรวจ + เงินเข้ากระเป๋า: trigger ใน `20261224000000_telegram_tax_topup.sql` (ส่งแค่ยอดเงินและชนิด ไม่ส่งเลขภาษี/ที่อยู่/อีเมลลูกค้า)

---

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
| ระบบล่ม | Monitoring + Recovery | ⬜ health check `/api/v1/health` + แจ้ง Telegram |
| ฐานข้อมูล | Backup + ทดสอบ Restore | ⬜ ใช้ backup ของ Supabase + ซ้อม restore เดือนละครั้ง |

---

## 9. API สำหรับพาร์ทเนอร์ / ระบบภายนอก ⬜
ตอนนี้ endpoint สาธารณะ (สินค้า, ช่องทาง) เรียกได้เลย ส่วนที่ต้องเข้าระบบใช้ token ของผู้ใช้
อนาคต: ตาราง `api_keys` (hash ของคีย์, ชื่อ, scopes เช่น `catalog:read`, `orders:create`, rate limit, last_used_at)
- ส่ง `X-Api-Key` · ตรวจใน `common/guards/api-key.guard.ts` · หลังบ้าน `/admin/api-keys` (สร้าง/ปิด/ดูการใช้งาน)
- เว็บอื่นเรียกได้ตาม scope เท่านั้น และทุกการเรียกบันทึกใน audit log

---

## 10. ลำดับงานที่แนะนำ
1. ✅ ใบกำกับภาษีระยะ 1
2. ✅ Telegram + outbox (ใช้ร่วมกับใบกำกับระยะ 2 และแจ้งเตือนอื่น)
3. ⬜ ใบกำกับระยะ 2 (PDF จริงแนบอีเมล)
4. ⬜ Magic Decoration Studio
5. ✅ Music Studio
6. ⬜ รูปภาพ AVIF/thumbnail
7. ⬜ ทดสอบโหลด + monitoring + backup
8. ⬜ API key พาร์ทเนอร์
