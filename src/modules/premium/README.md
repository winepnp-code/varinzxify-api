# ระบบขายและส่งแอปพรีเมียมอัตโนมัติ (premium) — ระยะ 1

ขายบัญชีแอปพรีเมียมแบบ "จอหาร/รายที่" ที่ลูกค้าซื้อแล้วได้ข้อมูลทันที

- **ไม่มีการจองสต๊อก**: ดูสินค้า ใส่ตะกร้า หรือเติมเงิน ไม่ล็อกของ
- ลูกค้ากด "ซื้อทันทีด้วยยอดเงิน" แล้วฐานข้อมูลทำทุกขั้นในธุรกรรมเดียว (`buy_now`)

## ลำดับข้อมูล
```
รอบรับเข้า (stock_receipts) → ชุด/ฟอร์ม (stock_sets) → หน่วยขายรายจอ (inventory: set_id + slot)
```
- 1 ฟอร์ม + ติ๊กจอ 2,3,4,5 = 4 หน่วย (PIN แยกตามจอได้) · "– ไม่มีหมายเลขจอ" = 1 หน่วย
- `client_key` ของรอบและฟอร์มสร้างฝั่งหน้าเว็บครั้งเดียว → กดบันทึกซ้ำไม่สร้างหน่วยเพิ่ม
- ช่องบังคับไม่ครบ = หน่วย `draft` (ไม่ขาย) · ครบ = `available`
- สถานะหน่วย: `draft` · `available` (พร้อมขาย) · `reserved` (ชั่วคราวภายในธุรกรรมซื้อ) · `delivered` (ขายแล้ว) · `paused` · `expired` · `review` · `void`
- ค่าความลับ (รหัสผ่าน PIN โค้ด ลิงก์เชิญ) เข้ารหัส AES-256-GCM (`INVENTORY_ENCRYPTION_KEY`)
  - ไม่เขียนลง log
  - ไม่ส่งไปหน้าสาธารณะ
  - ไม่ถูกคัดลอกเมื่อ "คัดลอกรอบรับเข้า"

## ซื้อทันที (`buy_now` ใน migration `20261220000100_premium_stock.sql`)
1. ตรวจ idempotency key แล้วล็อกแถวแพ็กเกจ (ผู้ซื้อแพ็กเกจเดียวกันเข้าคิว) แล้วตรวจ key ซ้ำอีกครั้ง
2. เลือกหน่วยที่พร้อมขายและยังไม่หมดอายุภายในระยะแพ็กเกจ
   - ชุดที่มีพอในชุดเดียวก่อน → หมดอายุใกล้สุดก่อน → เก่าสุดก่อน
   - ใช้ `for update skip locked`
3. ของไม่พอ → `out_of_stock:<เหลือ>` (API ตอบ 409 พร้อม `details.available`) **ไม่ซื้อบางส่วน**
4. ราคา = `clearance_price` × จำนวน − ส่วนลด VIP (ระบบราคาสมาชิกเดิม)
5. สร้างออเดอร์ (wallet) → ตัดเงิน `pay_order_with_wallet` (เงินไม่พอ = `insufficient_balance` ยกเลิกทั้งธุรกรรม) → ส่งมอบหน่วย
6. ผิดพลาดขั้นไหนก็ตาม rollback ทั้งหมด: ไม่หักเงิน ไม่ตัดสต๊อก
7. แจ้งเตือน/อีเมล (`afterOrderPaid`) ทำหลังธุรกรรม ถ้าล้มเหลว log ไว้ ไม่กระทบเงิน/สต๊อก (ลูกค้ายังเปิดดูข้อมูลในเว็บได้)

ออเดอร์เก็บ `order_items.snapshot` ไว้ตอนซื้อ: กฎ (ชื่อ เนื้อหา version) และช่องที่แสดง
→ ร้านแก้กฎภายหลัง ออเดอร์เก่าไม่เปลี่ยน

ตะกร้าปกติ (`POST /orders`) ปฏิเสธแพ็กเกจพรีเมียม (`premium_buy_now_only`) เพราะเส้นทางนั้นจองสต๊อก 15 นาที

## API
| method | path | สิทธิ์ | หน้าที่ |
| --- | --- | --- | --- |
| GET | `/api/v1/premium/products/:id` | สาธารณะ | ข้อมูลก่อนซื้อ: จำนวนพร้อมขาย ช่องที่ลูกค้ากรอก สิ่งที่จะได้รับ กฎก่อนซื้อ (ไม่มีค่าจริง) |
| POST | `/api/v1/premium/buy` | ล็อกอิน | `{ variant_id, quantity 1–10, inputs, idempotency_key }` → `{ order_id, order_no, status, amount_satang, existing }` |
| GET | `/api/v1/premium/orders/:id/delivery` | เจ้าของ / `orders.manage` | ข้อมูลรับสินค้าทั้งออเดอร์ (ถอดรหัส) · คนอื่นได้ 404 |
| GET | `/api/v1/admin/premium/kinds` | แอดมิน | ชนิดช่อง |
| GET/POST | `/api/v1/admin/premium/templates` | `products.manage` | แม่แบบฟอร์ม |
| PUT/DELETE | `/api/v1/admin/premium/templates/:id` | `products.manage` | แก้/ลบ (ลบไม่ได้ถ้าผูกแพ็กเกจอยู่) |
| GET | `/api/v1/admin/premium/variants` | `inventory.manage` | รายการแพ็กเกจ + พร้อมขาย |
| GET/PUT | `/api/v1/admin/premium/variants/:id/setup` | `products.manage` | ผูกแม่แบบ + กฎ (เรียงลำดับ) + `expiry_mode` (`none`/`fixed`/`from_paid`) + `claim_days` |
| POST | `/api/v1/admin/premium/stock` | `inventory.manage` | เพิ่มสต๊อกหลายฟอร์ม (`dry_run: true` = ดูสรุป) |
| GET | `/api/v1/admin/premium/receipts?variant=` | `inventory.manage` | รอบรับเข้า + โครงฟอร์มไว้คัดลอก (ไม่มีความลับ) |
| GET | `/api/v1/admin/premium/units?variant=&receipt=&status=&expires_before=` | `inventory.manage` | ชุด + หน่วยรายจอ + จำนวนตามสถานะ |
| GET/PUT | `/api/v1/admin/premium/sets/:id` | `inventory.manage` | ดู/แก้ข้อมูลชุด (เฉพาะหน่วยที่ยังไม่ขาย) |
| POST | `/api/v1/admin/premium/sets/:id/pause` | `inventory.manage` | `{ paused }` พัก/เปิดขายทั้งชุด + ออเดอร์ที่ได้รับผลกระทบ |
| POST | `/api/v1/admin/premium/products/:id/copy` | `products.manage` | คัดลอกสินค้าเป็นร่าง (ไม่รวมสต๊อก/รูป) |

คลังกฎใช้ทรัพยากรหลังบ้านทั่วไป `/api/v1/admin/r/rule_sets` (`admin/resources.ts`)
- แก้ชื่อ เนื้อหา หรือช่วงเวลา → `version` +1 อัตโนมัติ

งานตั้งเวลา `premium-expire` (`/api/cron/premium-expire` ทุก 15 นาที) เปลี่ยนหน่วยที่เลยวันหมดอายุเป็น `expired`

## หน้าเว็บ (varinzxify-client)
- หลังบ้าน `/admin/premium` มี 4 แท็บ:
  - เพิ่มสต๊อก
  - รายการสต๊อก
  - ตั้งค่าแพ็กเกจ
  - แม่แบบฟอร์ม
  - คอมโพเนนต์อยู่ใน `components/features/admin/premium/`
- หน้าสินค้า: `components/features/products/premium-buy.tsx` (ใน package-picker แทนปุ่มตะกร้า)
- ข้อมูลรับสินค้า: `components/features/account/premium-delivery.tsx` ในหน้า `/account/orders/[id]`
  - คัดลอกได้รายช่อง / ทั้งชิ้น / เฉพาะที่เลือก / ทั้งรอบ
  - มีแบบย่อและแบบเต็ม เวลาเป็นเวลาไทย
- ชนิดช่องฝั่งหน้าเว็บ `lib/premium.ts` ต้องตรงกับ `dtos/premium.dto.ts`

## ทดสอบ
`local-supabase.spec.ts` → "premium apps: …" ครอบคลุม:
- จอ 2–5 ได้ 4 หน่วย และบันทึกซ้ำไม่เพิ่ม
- ซื้อ 2 แล้วเหลือ 2
- ส่ง key ซ้ำได้ออเดอร์เดิม
- ของไม่พอหรือเงินไม่พอ ไม่หักเงิน
- แย่งจอสุดท้าย สำเร็จคนเดียว
- คนอื่นได้ 404
- กฎเป็นฉบับที่บันทึกตอนซื้อ
- ตะกร้าถูกปฏิเสธ
- พักชุดแล้วเห็นออเดอร์ที่ได้รับผลกระทบ
- คัดลอกสินค้า

ข้อจำกัด: PGlite (ฐานข้อมูลจำลอง) มีการเชื่อมต่อเดียว การทดสอบพร้อมกันจึงยืนยันได้แค่ผลลัพธ์ ไม่ได้รันขนานจริง ส่วน Postgres จริงใช้การล็อกแถวแพ็กเกจและ `skip locked`
