# รับรหัสยืนยันจากอีเมล (mail-codes)

หน้าร้าน `/code` (หรือ `code.<โดเมน>` เช่น code.varinzxify.com — `varinzxify-client/src/proxy.ts` พาหน้าแรกของ subdomain ไปที่ `/code`)

ลูกค้าที่ซื้อบัญชีแชร์ (Netflix, Disney+, TrueID, ChatGPT, HBO Max, Prime Video) กดขอรหัสในแอป → บริการส่งรหัสไปที่อีเมลของร้าน
→ ลูกค้าเลือกบริการ + กรอกอีเมลบัญชี → ระบบค้นกล่องอีเมลร้าน (IMAP) → ส่งกลับ **เฉพาะรหัสตัวเลข หรือ ลิงก์ยืนยันที่อนุญาต** ของอีเมลล่าสุดภายใน N นาที

## ไฟล์
| ไฟล์ | หน้าที่ |
| --- | --- |
| `mail-code.registry.ts` | ทะเบียนบริการ (โดเมนผู้ส่ง, จำนวนหลักรหัส, ลิงก์ที่อนุญาต) + ดึงรหัส/ลิงก์จากอีเมล |
| `mail-inbox.ts` | ข้อมูลกล่องอีเมล (ตาราง `mail_inbox`) + ค้นอีเมลผ่าน IMAP (`imapflow` + `postal-mime`) |
| `mail-code.service.ts` | ตรวจสิทธิ์ ค้นรหัส บันทึกประวัติ + หลังบ้าน (บันทึกแล้วล็อก / ปลดล็อก / ทดสอบ) |
| `mail-code.controller.ts` | เส้นทาง API |
| migration `20261218000000_mail_codes.sql` | `mail_inbox` (ล็อกด้วย trigger + audit ตัดรหัสผ่าน), `mail_code_lookups`, ค่าตั้ง `mail_codes` |

## API
| เมธอด | เส้นทาง | สิทธิ์ | รายละเอียด |
| --- | --- | --- | --- |
| GET | `/mail-codes` | สาธารณะ | `{ enabled, login_required, window_minutes, services: [{ key, label, hint }] }` |
| POST | `/mail-codes/lookup` | ตามค่าตั้ง | `{ service, email }` → `{ found, code, link, received_at, expires_at }` · จำกัด 6 ครั้ง/นาที · ปิด 422 · ไม่มีสิทธิ์ 403 `mail_not_owned` · IMAP ล่ม 503 |
| GET | `/admin/mail-codes/inbox` | settings.manage | ไม่คืนรหัสผ่าน |
| PUT | `/admin/mail-codes/inbox` | super_admin | `{ host, port, secure, username, password, mailbox }` → เข้ารหัส + **ล็อกทันที** · ล็อกอยู่ 409 |
| POST | `/admin/mail-codes/inbox/unlock` | super_admin | `{ confirm: "ปลดล็อก" }` + แจ้งเตือน super_admin ทุกคน |
| POST | `/admin/mail-codes/inbox/test` | settings.manage | ล็อกอิน IMAP จริง |
| GET | `/admin/mail-codes/lookups` | orders.manage | ประวัติ 100 รายการล่าสุด |

## ความปลอดภัย
- **ค่าเริ่มต้น: ต้องเข้าสู่ระบบ และอีเมลต้องอยู่ในบัญชีที่ร้านส่งมอบให้ลูกค้าคนนั้น** (ถอดรหัส `inventory` ที่ส่งมอบให้เขา เทียบอีเมลทั้งคำ · บัญชีหมดอายุ `account_expires_at` = ไม่ให้) ทีมงานที่มี orders.manage ค้นได้ทุกอีเมล
- เปิด `public_access` = ใครก็ค้นได้ (แบบเว็บเดิม) → ควรตั้ง `email_domains` จำกัดเฉพาะโดเมนอีเมลของร้าน
- เชื่อเฉพาะอีเมลจากโดเมนผู้ส่งของบริการ (`netflix.com.evil.io` ไม่ผ่าน) · ส่งกลับแค่รหัส/ลิงก์ ไม่ส่งเนื้อหาอีเมล
- ลิงก์: เฉพาะที่อยู่ใน allowlist ของบริการ (เช่น Netflix `account/travel/verify`, `update-primary-location`) และ **ไม่ส่งลิงก์รีเซ็ตรหัสผ่าน/เปลี่ยนอีเมล/จัดการบัญชี/ยกเลิกเด็ดขาด**
- ทุกการค้นบันทึกใน `mail_code_lookups` (ไม่เก็บรหัสที่ได้) · จำกัดความถี่ `mailcode` ใน `rate-limit.guard.ts`
- รหัสผ่านกล่องอีเมลเข้ารหัส AES-GCM (`INVENTORY_ENCRYPTION_KEY`) · บันทึกแล้วล็อก · trigger `mail_inbox_guard` กันแก้ตอนล็อก

## ตั้งค่าใช้งานจริง (เจ้าของร้าน)
1. ให้อีเมลบัญชีที่ขายทั้งหมดส่งเข้ากล่องเดียว: โดเมนตัวเองแบบ catch-all / forward ทุกอีเมลไปที่ Gmail ร้าน
2. Gmail: เปิด IMAP + 2-Step Verification → สร้าง "รหัสผ่านแอป"
3. `/admin/mail-codes` → กรอก imap.gmail.com / 993 / อีเมล / รหัสผ่านแอป → บันทึก (ล็อก) → ทดสอบเชื่อมต่อ
4. `/admin/settings/mail_codes` → เปิด · เลือกบริการ · ตั้งสิทธิ์
5. code.varinzxify.com: ชี้ DNS subdomain มาที่เว็บหน้าร้าน + เพิ่มโดเมนในโฮสต์ (Vercel → Domains)
6. สต๊อกบัญชีต้องมีอีเมลบัญชีอยู่ในข้อความที่ส่งมอบ (เช่น `อีเมล: nf01@shop.com รหัส: ...`) ระบบใช้ตรวจว่าใครซื้อ

## เพิ่มบริการใหม่
1 รายการใน `MAIL_SERVICES` + ช่อง boolean ชื่อเดียวกันใน `settingSchemas.mail_codes` (settings.dto.ts) + ป้ายใน `settings-meta.ts` ฝั่งหน้าเว็บ

## เทสต์
- `mail-code.registry.spec.ts` ดึงรหัส/ลิงก์ (ข้ามปี/เบอร์โทร, โดเมนปลอม, ไม่ส่งลิงก์รีเซ็ต)
- `local-supabase.spec.ts` → "mail codes: …" (สิทธิ์ผู้ซื้อ, อีเมลคล้ายกัน, อีเมลเก่า, เปิดสาธารณะ + จำกัดโดเมน, ล็อกกล่องอีเมล, audit)
