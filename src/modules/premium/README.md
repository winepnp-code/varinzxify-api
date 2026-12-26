# ระบบขายและส่งแอปพรีเมียมอัตโนมัติ (premium) — ระยะ 1 + 2 + 3 (ตามแผนเจ้าของ)

ขายบัญชีแอปพรีเมียมแบบ "จอหาร/รายที่" ที่ลูกค้าซื้อแล้วได้ข้อมูลทันที

- **ไม่มีการจองสต๊อก**: ดูสินค้า ใส่ตะกร้า หรือเติมเงิน ไม่ล็อกของ
- ลูกค้ากด "ซื้อทันทีด้วยยอดเงิน" แล้วฐานข้อมูลทำทุกขั้นในธุรกรรมเดียว (`buy_now`)

## ลำดับข้อมูล
```
รอบรับเข้า (stock_receipts) → ชุด/ฟอร์ม (stock_sets) → หน่วยขายรายจอ (inventory: set_id + slot)
```
- 1 ฟอร์ม + ติ๊กจอ 2,3,4,5 = 4 หน่วย (PIN แยกตามจอได้) · "– ไม่มีหมายเลขจอ" = 1 หน่วย
- ลงสต๊อกได้ 2 ทาง ใช้ฟอร์มเดียวกัน (`stock-intake.tsx`): `/admin/products/[id]/stock/add` (ปุ่ม «เพิ่มสต๊อก» ในตาราง `/admin/products/[id]/stock`) และ `/admin/premium?tab=stock`
- แพ็กเกจที่ยังไม่มีแม่แบบ: ฟอร์มขึ้นช่องให้กรอกเลย ส่ง `form_template_id` มากับ `POST /admin/premium/stock` → ตั้งแม่แบบให้ตอนบันทึกครั้งแรก (ต้องมี `products.manage`)
- สต๊อกเดิม (ไม่มี `set_id`) ย้ายเข้าระบบรายจอเองตอนตั้งแม่แบบ/ลงของ (`premium.old-stock.ts`) เพราะ `buy_now` ขายเฉพาะชิ้นที่มีชุด · ข้อความเดิมอยู่ในช่อง «ข้อมูลบัญชี»
- `note` ของฟอร์ม = หมายเหตุ/กฎการใช้งาน (คัดลอกจากคลังกฎ แก้ได้) → ส่งให้ลูกค้าเป็นช่อง `usage_rule` และใช้แทนกฎหลังซื้อของแพ็กเกจ
- ฟอร์มที่บันทึกพร้อมกันขายตามเลขฟอร์ม แล้วตามเลขจอ (`keepFormOrder`)
- `client_key` ของรอบและฟอร์มสร้างฝั่งหน้าเว็บครั้งเดียว → กดบันทึกซ้ำไม่สร้างหน่วยเพิ่ม
- ช่องบังคับไม่ครบ = หน่วย `draft` (ไม่ขาย) · ครบ = `available`
- สถานะหน่วย: `draft` · `available` (หน้าเว็บแสดง «ว่าง») · `reserved` (ชั่วคราวภายในธุรกรรมซื้อ) · `delivered` (ขายแล้ว) · `paused` · `expired` · `review` · `void`
- ค่าความลับ (รหัสผ่าน PIN โค้ด ลิงก์เชิญ) เข้ารหัส AES-256-GCM (`INVENTORY_ENCRYPTION_KEY`)
  - ไม่เขียนลง log
  - ไม่ส่งไปหน้าสาธารณะ
  - ไม่ถูกคัดลอกเมื่อ "คัดลอกรอบรับเข้า"

## พร้อมส่ง / พรีออเดอร์ (migration `20270105002900_premium_preorder.sql`)
ตั้งที่หน้าแก้สินค้า → แพ็กเกจแบบพรีเมียม → «ประเภทการขาย» (`product_variants.sale_type`) · สั่งทำ (`made_to_order`) ใช้กับแอปพรีเมียมไม่ได้
- **พร้อมส่ง (`instant`)**: เหมือนเดิม ล็อกแถวแพ็กเกจ → คนที่กดพร้อมกันต่อคิวตามลำดับที่คำขอถึงฐานข้อมูล ตัดสต๊อกทีละคน
  - ของไม่พอ = `out_of_stock` ไม่หักเงิน · หน้าร้าน (`premium-buy.tsx`) ดึงยอดสดทุก 10 วินาที ของหมด = ปุ่ม «สินค้าหมด» กดไม่ได้
- **พรีออเดอร์ (`preorder`)**: จ่ายเต็มตอนสั่ง (ยอดเงิน หรือ QR/บัตร)
  - ไม่มีคิวและของพอ → ส่งทันที
  - ของไม่พอหรือมีคนรออยู่ → ออเดอร์ `processing` รายการ `delivery_note = paid_no_stock` (คิวเดิมของ «จ่ายแล้วรอของ»)
  - เติมสต๊อก → `premium_fulfil_waiting` ส่งตามเวลาจ่าย (`orders.paid_at`) คนก่อนได้ก่อน · ไม่ส่งบางส่วน
  - กันแซงคิว: `premium_allocate` ไม่หยิบของให้รายการที่ยังมีคนจ่ายก่อนรออยู่ (หัวคิวขอ 2 จอ มีของ 1 = ทุกคนรอ)
  - ลำดับคิว: `premium_queue_position(item)` → API ส่ง `queue_position` ตอนซื้อ และในข้อมูลรับสินค้า · หน้าสินค้าส่ง `waiting` (จำนวนคิว)
  - คืนเงินคิวได้ด้วย `premium_refund_item` (งานค้าง → «คืนเงิน»)

## ซื้อทันที (`buy_now` ใน migration `20261220000100_premium_stock.sql`)
1. ตรวจ idempotency key แล้วล็อกแถวแพ็กเกจ (ผู้ซื้อแพ็กเกจเดียวกันเข้าคิว) แล้วตรวจ key ซ้ำอีกครั้ง
2. เลือกหน่วยที่พร้อมขายและยังไม่หมดอายุภายในระยะแพ็กเกจ
   - ชุดที่มีพอในชุดเดียวก่อน → หมดอายุใกล้สุดก่อน → เก่าสุดก่อน
   - ใช้ `for update skip locked`
3. ของไม่พอ → `out_of_stock:<เหลือ>` (API ตอบ 409 พร้อม `details.available`) **ไม่ซื้อบางส่วน**
4. ราคา = `clearance_price` × จำนวน − ส่วนลด VIP (ระบบราคาสมาชิกเดิม)
5. สร้างออเดอร์ (wallet) → ตัดเงิน `pay_order_with_wallet` (เงินไม่พอ = `insufficient_balance` ยกเลิกทั้งธุรกรรม) → ส่งมอบหน่วย
6. ผิดพลาดขั้นไหนก็ตาม rollback ทั้งหมด: ไม่หักเงิน ไม่ตัดสต๊อก
7. แจ้งเตือน/อีเมลผ่านคิว `outbox` (ระยะ 2):
   - trigger ใส่คิว `order_paid` ในธุรกรรมเดียวกับการซื้อ → ซื้อสำเร็จต้องมีคิว
   - API ส่งทันทีหลังซื้อ (`runOutbox({ ref })`) ถ้าล้มเหลว cron `outbox` (ทุก 1 นาที) ลองใหม่ 2/4/8/16 นาที ครบ 5 ครั้ง = `failed`
   - ล้มเหลวไม่กระทบเงิน สต๊อก หรือการเปิดดูข้อมูลในเว็บ
   - ส่งซ้ำปลอดภัย: อีเมลมี idempotency key ต่อออเดอร์ และแจ้งเตือนในเว็บบันทึกหลังอีเมลสำเร็จ
   - ไฟล์: `premium.outbox.ts` (เพิ่มชนิดงานใหม่ที่ `outboxHandlers` + check ของคอลัมน์ `kind`)

ออเดอร์เก็บ `order_items.snapshot` ไว้ตอนซื้อ: กฎ (ชื่อ เนื้อหา version) และช่องที่แสดง
→ ร้านแก้กฎภายหลัง ออเดอร์เก่าไม่เปลี่ยน

## เคลมรายจอ: แอดมินเปลี่ยนเฉพาะหน่วยนั้น (migration `20261222000000_premium_claims.sql`)
- ลูกค้ากด "แจ้งเคลม" ในการ์ด (ภายใน `claim_days` นับจากเวลาชำระ) → DB `premium_claim_unit`
  - หน่วยเดิมเป็น `review` (การ์ดซ่อนค่าเดิม) + `premium_claims` สถานะ `pending`
  - เปิดตั๋วในระบบแจ้งปัญหาเดิม (`support_tickets` + `warranty_claims`)
  - **ระบบไม่เปลี่ยนให้เอง**
- แอดมินตรวจที่ `/admin/premium` แท็บ «งานค้าง»
  - «ส่งชิ้นใหม่ (อัตโนมัติ)» = `premium_replace_claim` (p_unit null)
    - หยิบจอว่าง แพ็กเกจเดียวกัน ชุดอื่นก่อน ชุดต้องใช้ได้ไม่น้อยกว่าสิทธิ์เดิม
    - ไม่มี = `no_replacement`
  - «เลือกจอเอง» = ส่ง `unit_id` (ต้องแพ็กเกจเดียวกันและว่าง)
  - «ไม่อนุมัติ» = `premium_reject_claim`: หน่วยเดิมกลับเป็น `delivered` + แจ้งเหตุผล
- ประวัติสิทธิ์เดิม (`unit_id`) → สิทธิ์ใหม่ (`replacement_unit_id`) อยู่ใน `premium_claims`
  - ลูกค้าเห็นใน "ประวัติการเคลม" ของการ์ด และหน่วยใหม่มีป้าย «ชิ้นทดแทน»
- จอเดิมที่ถูกเปลี่ยนแล้ว**คง `review`** (ไม่กลับมาขายเอง)
  - แสดงเป็น "จอเดิมรอตรวจ" ในงานค้าง
  - แอดมินกด «ตรวจแล้ว ขายต่อได้» หรือ «ยกเลิกจอ»
- ข้อผิดพลาด:
  - แจ้งซ้ำ = `claim_exists`
  - พ้นระยะ = `claim_closed`
  - ไม่ใช่เจ้าของ = 404
  - ตรวจซ้ำ = `claim_not_pending`

## งานค้าง · อัปเดตหลายรายการ · CSV · แจ้งใกล้หมด (ระยะ 2)
- `GET /admin/premium/worklist` คำนวณสดทุกครั้ง
  - `problems` = outbox `failed` / ลองใหม่อยู่ · `claims` + `review_units` · `low_stock` · `expiring` (ชุดหมดอายุใน 7 วัน)
  - ป้ายเมนู = `WorkCounts.premium` (เคลมรอตรวจ + outbox failed) ใน `admin/worklist.service.ts`
- `POST /admin/premium/outbox/:id/retry` ส่งแจ้งเตือนออเดอร์เดิมใหม่ (ไม่หักเงิน/ไม่ตัดสต๊อก)
- `POST /admin/premium/units/bulk { ids, action }`
  - `pause` (ว่าง/ร่าง → พัก) · `resume` · `reviewed` (จอเดิมรอตรวจที่ไม่มีเคลมค้าง → ว่าง ล้างการผูกออเดอร์) · `void`
  - จอที่สถานะไม่ตรงเงื่อนไขถูกข้าม และตอบ `{ changed, skipped }`
- ตรวจรายการซ้ำใน `saveStock` (`summary.duplicates`)
  - กุญแจ = ค่าอีเมล → โค้ด → ลิงก์เชิญตัวแรก + หมายเลขจอ
  - `batch` = ซ้ำในรอบที่ส่ง · `stock` = ซ้ำกับสต๊อกเดิม (ถอดรหัสชุดของแพ็กเกจมาเทียบ ไม่รวมจอที่ยกเลิก)
  - บันทึกจริงที่มีรายการซ้ำ = `409 duplicate_stock` เว้นแต่ `allow_duplicates: true`
- นำเข้า CSV ทำที่หน้าเว็บ (`lib/premium-csv.ts`) แล้วส่งเป็นฟอร์มปกติ
  - 1 แถว = 1 จอ · แถวบัญชีเดียวกันรวมเป็นฟอร์มเดียว
  - วันเวลารองรับ ค.ศ./พ.ศ.
- แจ้งเตือนใกล้หมด: trigger `inventory_low_stock_alert`
  - จอว่างลดลงจนเหลือ ≤ `low_stock_threshold` → แจ้งเตือนในเว็บถึงพนักงาน `inventory.manage` 1 ครั้ง
  - เติมเกินเกณฑ์ = รีเซ็ต (`product_variants.low_stock_alerted_at`)
- ชนิดช่อง `link_expires_at` (วันหมดอายุลิงก์) แยกจาก `expires_at` (หมดอายุบัญชี)
  - การ์ดแสดงแยก: สิทธิ์ใช้ได้ถึง · ลิงก์หมดอายุ · แจ้งเคลมได้ถึง

## แจ้งลูกค้าทั้งชุด (ระยะ 2)
`POST /admin/premium/sets/:id/notify { title, message }` → แจ้งเตือนในเว็บ 1 ข้อความต่อออเดอร์ที่ได้หน่วยจากชุดนั้น (event `notified`)
ในหน้าเว็บเรียกได้จากปุ่ม "แจ้งลูกค้าในชุด" หรือหลังพักขายทั้งชุด

ตะกร้าปกติ (`POST /orders`) ปฏิเสธแพ็กเกจพรีเมียม (`premium_buy_now_only`) เพราะเส้นทางนั้นจองสต๊อก 15 นาที

## API
| method | path | สิทธิ์ | หน้าที่ |
| --- | --- | --- | --- |
| GET | `/api/v1/premium/products/:id` | สาธารณะ | ข้อมูลก่อนซื้อ: จำนวนพร้อมขาย ช่องที่ลูกค้ากรอก สิ่งที่จะได้รับ กฎก่อนซื้อ (ไม่มีค่าจริง) |
| POST | `/api/v1/premium/buy` | ล็อกอิน | `{ variant_id, quantity 1–10, inputs, idempotency_key }` → `{ order_id, order_no, status, amount_satang, existing }` |
| GET | `/api/v1/premium/orders/:id/delivery` | เจ้าของ / `orders.manage` | ข้อมูลรับสินค้าทั้งออเดอร์ (ถอดรหัส) · คนอื่นได้ 404 |
| POST | `/api/v1/premium/units/:id/claim` | เจ้าของ | `{ reason }` → `{ ticket_no, replaced: false, order_id }` (รอแอดมินเปลี่ยน) |
| GET | `/api/v1/admin/premium/worklist` | `inventory.manage` | งานค้าง 4 หมวด |
| GET | `/api/v1/admin/premium/claims?status=` | `inventory.manage` / `support.manage` | เคลม `pending`/`replaced`/`rejected` + จอเดิม/ใหม่ |
| POST | `/api/v1/admin/premium/claims/:id/replace` | `inventory.manage` / `support.manage` | `{ unit_id?, note? }` เปลี่ยนเฉพาะหน่วยนั้น |
| POST | `/api/v1/admin/premium/claims/:id/reject` | `inventory.manage` / `support.manage` | `{ note }` ไม่อนุมัติ |
| POST | `/api/v1/admin/premium/units/bulk` | `inventory.manage` | `{ ids, action: pause\|resume\|reviewed\|void }` |
| POST | `/api/v1/admin/premium/outbox/:id/retry` | `inventory.manage` | ส่งแจ้งเตือนออเดอร์เดิมใหม่ |
| POST | `/api/v1/admin/premium/sets/:id/notify` | `inventory.manage` | `{ title, message }` → `{ notified }` |
| GET | `/api/v1/admin/premium/kinds` | แอดมิน | ชนิดช่อง |
| GET/POST | `/api/v1/admin/premium/templates` | `products.manage` | แม่แบบฟอร์ม |
| PUT/DELETE | `/api/v1/admin/premium/templates/:id` | `products.manage` | แก้/ลบ (ลบไม่ได้ถ้าผูกแพ็กเกจอยู่) |
| GET | `/api/v1/admin/premium/variants` | `inventory.manage` | รายการแพ็กเกจ + พร้อมขาย |
| GET/PUT | `/api/v1/admin/premium/variants/:id/setup` | `products.manage` | ผูกแม่แบบ + กฎ (เรียงลำดับ) + `expiry_mode` (`none`/`fixed`/`from_paid`) + `claim_days` |
| POST | `/api/v1/admin/premium/stock` | `inventory.manage` | เพิ่มสต๊อกหลายฟอร์ม (`dry_run: true` = ดูสรุป) |
| GET | `/api/v1/admin/premium/receipts?variant=` | `inventory.manage` | รอบรับเข้า + โครงฟอร์มไว้คัดลอก (ไม่มีความลับ) |
| GET | `/api/v1/admin/premium/units?variant=&receipt=&status=&expires_before=` | `inventory.manage` | ชุด + หน่วยรายจอ + จำนวนตามสถานะ |
| GET | `/api/v1/admin/premium/stock-items?variant=&q=&status=&sort=&page=&size=` | `inventory.manage` | ตารางรายชิ้น (ถอดรหัส) เรียงตามลำดับขาย + `ref` รหัสอ้างอิง |
| POST | `/api/v1/admin/premium/variants/:id/withdraw` | `inventory.manage` | `{ count }` ดึงชิ้นพร้อมขายออกไปใช้เอง → สถานะ `void` คืนข้อมูลที่ดึงได้ |
| POST | `/api/v1/admin/premium/variants/:id/clear` | `inventory.manage` | ลบทุกชิ้นที่ยังไม่ขาย (`void`) ไม่แตะของที่ขายแล้ว |
| GET/PUT | `/api/v1/admin/premium/sets/:id` | `inventory.manage` | ดู/แก้ข้อมูลชุด (เฉพาะหน่วยที่ยังไม่ขาย) |
| POST | `/api/v1/admin/premium/sets/:id/pause` | `inventory.manage` | `{ paused }` พัก/เปิดขายทั้งชุด + ออเดอร์ที่ได้รับผลกระทบ |
| POST | `/api/v1/admin/premium/products/:id/copy` | `products.manage` | คัดลอกสินค้าเป็นร่าง (ไม่รวมสต๊อก/รูป) |

คลังกฎใช้ทรัพยากรหลังบ้านทั่วไป `/api/v1/admin/r/rule_sets` (`admin/resources.ts`)
- แก้ชื่อ เนื้อหา หรือช่วงเวลา → `version` +1 อัตโนมัติ

งานตั้งเวลา `premium-expire` (`/api/cron/premium-expire` ทุก 15 นาที) เปลี่ยนหน่วยที่เลยวันหมดอายุเป็น `expired`

## หน้าเว็บ (varinzxify-client)
- หลังบ้าน `/admin/premium` มี 4 แท็บ:
  - งานค้าง (`worklist.tsx`)
  - เพิ่มสต๊อก (+ «นำเข้า CSV» `csv-import.tsx` · ปุ่ม «ลบฟอร์ม» «บันทึกทั้งหมด»)
  - รายการสต๊อก (`stock-table.tsx` ตารางทีละชิ้น ใช้ร่วมกับหน้าจัดการสต๊อกของสินค้า · แก้/แจ้งลูกค้า `set-editor.tsx`)
  - แม่แบบฟอร์ม
  - ตั้งแม่แบบ/กฎ/ช่วงเคลมของตัวเลือกสินค้าที่หน้าสินค้า `/admin/products/[id]` (`product-editor.tsx`)
  - คอมโพเนนต์อยู่ใน `components/features/admin/premium/`
- หน้าสินค้า: `components/features/products/premium-buy.tsx` (ใน package-picker แทนปุ่มตะกร้า)
- ข้อมูลรับสินค้า: `components/features/account/premium-delivery.tsx` ในหน้า `/account/orders/[id]`, «ประวัติการสั่งซื้อ» และ «สินค้าของฉัน» (`/account/packages`, `my-products.tsx`)
  - สถานะ «รับทันที» / «รอส่ง · ภายใน …» ของทุกรายการ: `delivery-status.tsx`
  - «คัดลอกช่องนี้» · «คัดลอกรายการนี้» · «คัดลอกที่เลือก» · «คัดลอกทั้งรอบซื้อ»
  - มีแบบย่อและแบบเต็ม เวลาเป็นเวลาไทย
- ชนิดช่องฝั่งหน้าเว็บ `lib/premium.ts` ต้องตรงกับ `dtos/premium.dto.ts`


## ระยะ 3 — ขยายระบบ (migration `20261223000000_premium_phase3_enum.sql` + `20261223000100_premium_phase3.sql`)
เจ้าของเลือกไว้: โควตาตัวแทน = จำกัดจำนวนที่ซื้อ · ต่ออายุ = จอเดิมถ้าบัญชียังใช้ได้ถึงวันใหม่ · ผู้ให้บริการ = ตัวเชื่อม HTTP ทั่วไป

**1) ซื้อซ้ำ / ต่ออายุ** — `POST /premium/units/:id/renew { idempotency_key }` → DB `premium_renew_unit`
- ต่อได้เมื่อ: เป็นเจ้าของ · แพ็กเกจ `renewable` + มี `duration_days` + `expiry_mode` ไม่ใช่ none · ชุดยังเปิดและ `expires_at` ≥ วันใหม่
- วันใหม่ = max(วันหมดเดิม, ตอนนี้) + duration_days · ตัดยอดเงินในธุรกรรมเดียว (ราคาตัวแทน/VIP เหมือนซื้อ)
- ไม่ได้ = `renew_set_ends` → การ์ดรับสินค้าแสดงปุ่ม «ซื้อซ้ำ» (ไปหน้าสินค้า) แทน
- ข้อมูลรับสินค้า (`delivery`) มี `units[].renew { status: ok|set_ends, until, price_satang }` · `items[].renewal` · `buy_again_href`

**2) แจ้งหมดอายุ** — cron `premium-reminders` ทุกชั่วโมง → DB `premium_expiry_reminders(remind_days, remind_email)`
- แจ้งในเว็บ + คิวอีเมล `unit_expiring` ครั้งเดียวต่อรอบ (`inventory.expiry_reminded_at`) · ต่ออายุแล้วล้างค่า → แจ้งรอบใหม่ได้
- ค่าตั้ง `premium_ops.remind_days` / `remind_email` (/admin/settings/premium_ops)

**3) รายงานต้นทุน/กำไรตามรอบรับเข้า** — `GET /admin/premium/report?from=&to=` (`premium.ops.ts`, แท็บ «รายงาน»)
- `totals` = ยอดที่จ่ายในช่วง (ขายใหม่ · ต่ออายุ · รายได้หลังส่วนลด · ต้นทุนตาม `unit_cost_satang` · คืนเงิน)
- `receipts` = รอบที่รับในช่วง: ทุนรอบ vs รายได้จากจอที่ขายจากรอบนั้น + การต่ออายุจอเหล่านั้น (จอที่ส่งแทนเคลมไม่นับรายได้ซ้ำ)

**4) ราคาตัวแทน + โควตาตัวแทน** — บทบาท `reseller` (ตั้งที่หน้าสมาชิก `POST /admin/customers/:id/reseller`)
- แพ็กเกจ: `reseller_price_satang` (ว่าง = ปลีก) · `reseller_quota` + `reseller_quota_period` (day/month เวลาไทย, ว่าง = ไม่จำกัด)
- DB `premium_price_for` (ตัวแทน = ราคาตัวแทน ไม่ลด VIP ซ้ำ) · `premium_quota_left` นับออเดอร์จ่ายแล้ว + รอจ่ายที่ยังไม่หมดเวลา ไม่นับต่ออายุ
- เกินโควตา = `409 reseller_quota` + `details.quota_left` · หน้าเว็บดูราคา/โควตาของตัวเองที่ `GET /premium/products/:id/me`
- ตัวแทนไม่ใช่พนักงาน: ไม่มีสิทธิ์หลังบ้าน ไม่ขึ้นในรายชื่อพนักงาน

**5) Telegram** — `shared/notify/telegram.ts` · ตั้ง Bot Token, Chat ID และเหตุการณ์ที่ `/admin/settings/telegram`
- `GET /admin/telegram/token` แสดงสถานะ และ `PUT /admin/telegram/token` ตรวจสอบบอตกับ Telegram ก่อนเขียนทับคีย์เดิม ต้องมีสิทธิ์ `settings.manage`
- ตัวส่งข้อความใช้โทเคนที่บันทึกแบบเข้ารหัสด้วย `INVENTORY_ENCRYPTION_KEY` ก่อน แล้วใช้ `TELEGRAM_BOT_TOKEN` จาก environment เมื่อยังไม่มีค่าที่บันทึก
- DB `queue_telegram(event, text)` ใส่คิว outbox `telegram` เมื่อเปิดใช้ + เปิดเหตุการณ์นั้น: `order_paid` · `low_stock` · `claim` · `delivery_failed` (งานคิวล้มเหลวครบ 5 ครั้ง) · `paid_no_stock` · `report` · นอกระบบพรีเมียม: `tax_request` (คำขอใบกำกับภาษี) · `topup` (สลิปรอตรวจ + เงินเข้ากระเป๋า) ใน `20261224000000_telegram_tax_topup.sql`
- ข้อความไม่มีค่าความลับ และไม่ใส่ข้อความที่ลูกค้าพิมพ์ตอนเคลม · ปุ่มทดสอบ `POST /admin/telegram/test` · คิวรวมข้อความ Telegram ที่รอในรอบเดียวกันเป็นก้อนเดียว (≤ 3,800 ตัวอักษร) กันโดน Telegram จำกัด ~20 ข้อความ/นาที

**6) รายงานทางอีเมล** — cron `premium-report` 08:00 เวลาไทย · `premium_ops.report_enabled` / `report_emails` / `report_frequency` (daily = เมื่อวาน · weekly = วันจันทร์ สรุป 7 วัน)
- อีเมล (idempotency key ต่อวัน) + Telegram เหตุการณ์ `report` · ตัวเลขสรุปเท่านั้น

**7) ตัวเชื่อมผู้ให้บริการ (HTTP)** — ตาราง `provider_connectors` · `premium.provider.ts` · แท็บ «ผู้ให้บริการ»
- ผูกแพ็กเกจ (`provider_connector_id`) ที่หน้าสินค้า → ไม่ใช้สต๊อกร้าน (`available = null`)
- เงินเข้า → `mark_order_paid` ตั้งรายการ `provider_pending` + คิว `provider_allocate` → `allocateFromProvider`
  - คำขอ `POST endpoint` JSON `{ request_id, order_no, product, variant, quantity, buyer_inputs[] }` + `X-Varinz-Signature` = hex HMAC-SHA256(body, คีย์ลับ) · `request_id` เดิมทุกครั้งที่ลองใหม่
  - ตอบ `{ codes: [...] }` หรือ `{ items: [{ fields: [{ label, value, kind? }], expires_at? }] }` → เข้ารหัสเก็บ → DB `premium_provider_deliver` (ทำซ้ำได้)
  - https เท่านั้น · ไม่ตาม redirect · timeout 15 วินาที · คีย์ลับเข้ารหัส ไม่ส่งกลับหน้าเว็บ
  - โหมดทดลอง = ไม่เรียกจริง ออกโค้ด `TEST-xxxx`

**8) จ่ายตรง QR/บัตร** — `POST /premium/buy-direct { ...buy, method: promptpay|card, card_token? }` (ค่าตั้ง `premium` + ต้องมี `OMISE_SECRET_KEY`)
- DB `premium_place_direct` สร้างออเดอร์รอจ่าย 15 นาที **ไม่จอง ไม่ตัดสต๊อก** (ตรวจของ ณ ตอนสร้าง กันจ่ายทั้งที่รู้ว่าหมด)
- QR = ไปหน้า `/payment?order=` เดิม · บัตร = token จาก Omise.js (เลขบัตรไม่ผ่าน API) → 3DS redirect หรือสำเร็จทันที
- เงินเข้า (webhook Omise → `mark_order_paid`) = ตัดสต๊อกตอนนั้นตามกติกา buy_now (`premium_allocate`) ไม่ส่งบางส่วน
- ของไม่พอ = `paid_no_stock` → งานค้าง «จ่ายแล้ว · รอส่ง»: เติมสต๊อกแล้วส่งเอง (`saveStock` + cron `premium-fulfil`) · «ส่งตอนนี้» `POST /admin/premium/items/:id/fulfil` · «คืนเป็นยอดเงิน» `POST /admin/premium/items/:id/refund` (DB `premium_refund_item` กันคืนซ้ำ)
- ยอดต่ำกว่า 20 บาท = จ่ายตรงไม่ได้ (ขั้นต่ำ Omise)

ทดสอบ: `local-supabase.spec.ts` → "premium phase 3: …" (ต่ออายุ/ซื้อซ้ำ · key ซ้ำไม่หักซ้ำ · ราคา/โควตาตัวแทน · จ่ายตรงรอของ→เติมแล้วส่ง · คืนเงินครั้งเดียว · ผู้ให้บริการทดลอง/จริงพร้อมลายเซ็น · แจ้งหมดอายุครั้งเดียว · คิว Telegram ไม่มีความลับ · ตัวเลขรายงาน)
ยังไม่ได้ทดสอบกับ Omise / Telegram / ผู้ให้บริการจริง (ไม่มีคีย์ในเครื่อง) — ทดสอบด้วยการเรียกฐานข้อมูลแทน webhook และ fetch จำลอง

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

"premium phase 2: …" ครอบคลุม:
- แจ้งเตือนล้มเหลวจริง: ซื้อสำเร็จ เปิดดูข้อมูลได้ คิวค้าง แล้ว cron ส่งสำเร็จโดยไม่ส่งซ้ำ
- เคลมรอแอดมิน · แอดมินเปลี่ยนได้จอจากชุดอื่น (จอเดิมยังรอตรวจ) · เปลี่ยนซ้ำ · ไม่อนุมัติ · คนอื่นเคลม 404 · พ้นระยะ
- งานค้าง · อัปเดตหลายรายการ (ข้ามจอที่ขายแล้ว) · ตรวจรายการซ้ำ · แจ้งเตือนใกล้หมด 1 ครั้ง/รีเซ็ต · ส่งแจ้งเตือนใหม่ไม่หักเงิน
- แจ้งลูกค้าทั้งชุด (ลูกค้าเห็นแค่ของตัวเอง)

ข้อจำกัด: PGlite (ฐานข้อมูลจำลอง) มีการเชื่อมต่อเดียว การทดสอบพร้อมกันจึงยืนยันได้แค่ผลลัพธ์ ไม่ได้รันขนานจริง ส่วน Postgres จริงใช้การล็อกแถวแพ็กเกจและ `skip locked`
