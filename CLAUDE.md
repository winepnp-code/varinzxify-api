# varinzxify-api: กฎการทำงาน (AI อ่านทุกครั้ง)

repo นี้ = หลังบ้าน (API + ฐานข้อมูล + business logic) คู่กับ https://github.com/winepnp-code/varinzxify-web
ถ้าทำงานในโฟลเดอร์รวม `varinzxify/` ให้อ่าน `../CLAUDE.md` ด้วย (วิธี commit/push ของทั้งโปรเจกต์)

## กฎหลัก
- ก่อน commit: `npm run typecheck` → `npm test` → `npm run build` ต้องผ่าน ไม่ผ่านห้าม commit · ห้าม commit `.env.local` หรือรหัสลับ
- ข้อความ commit เขียนตามความจริง 2 ส่วน: "สิ่งที่เจ้าของสั่ง:" และ "สิ่งที่ทำจริง:" (รวมบัคที่เจอ/สิ่งที่ยังไม่ได้ทำ)
- โค้ดเรียบง่าย คอมเมนต์ภาษาไทยบอกว่าใช้ทำอะไร เชื่อมไปไหน · อธิบายงานให้เจ้าของเป็นภาษาไทย

## เชื่อมกับหน้าเว็บ
- แก้ชนิดข้อมูลที่หน้าเว็บใช้ (types/, dtos/, service ที่ส่งออก) → `npm run typecheck` จะสร้าง `../varinzxify-client/api-types/` ใหม่ ต้อง commit ฝั่งหน้าเว็บด้วย
- แก้ `src/shared/validators/` → คัดลอกไป `../varinzxify-client/src/lib/validators/` (`validators-sync.spec.ts` ตรวจ)
- endpoint ที่หน้าเว็บเรียกต้องมีจริง (`app.contract.spec.ts` ตรวจ)

## ฐานข้อมูล
- แก้ schema ด้วย migration ใหม่ใน `supabase/migrations/` เท่านั้น ห้ามแก้ไฟล์ที่ commit แล้ว (ฐานข้อมูลที่รันไปแล้วจะไม่รันซ้ำ)
- ค่าใหม่ใน enum ต้องแยกไฟล์ migration (ใช้ใน transaction เดียวกันไม่ได้)
- ค่าตั้งใหม่: เพิ่มใน `settingSchemas` (มี `.default()` ทุกช่อง) + `SETTING_KEYS` ทั้ง 2 ฝั่ง + แถวเริ่มต้นใน migration
- ยังไม่มี Supabase จริง: ไม่ตั้ง `SUPABASE_URL` = ใช้ฐานข้อมูลจำลอง PGlite ในเครื่อง (`src/database/local/`) เทสต์ใน `local-supabase.spec.ts`

## แผนระบบในอนาคต
- **ก่อนเริ่มระบบใหม่ อ่าน `docs/ROADMAP.md`** (ใบกำกับภาษี, เอฟเฟกต์ตกแต่ง, เพลงประจำร้าน, Telegram, รูปภาพ, ความปลอดภัย, ความเร็ว, API พาร์ทเนอร์) แล้วทำตามสัญญา API ในนั้น เปลี่ยนสัญญาต้องแก้เอกสารในงานเดียวกัน
- แต่ละ module มี `README.md` ภาษาไทยบอก API ของตัวเอง (เช่น `src/modules/channels/`, `src/modules/invoices/`)
