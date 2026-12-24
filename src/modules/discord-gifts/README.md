# ร้านของตกแต่ง Discord (ผ่าน Nethinat Discord Gift)

ขายกรอบโปรไฟล์ เอฟเฟกต์ ป้ายชื่อ กรอบนอก และชุดบันเดิล ลูกค้าจ่ายจากกระเป๋าแล้วได้ลิงก์ `https://discord.gift/...`
คู่มือผู้ให้บริการ: https://decor.nethinatservice.com/api-docs (ไม่ขาย Nitro ผ่าน API)

- หน้าร้าน `/discord-gifts` · สถานะออเดอร์ `/discord-gifts/orders/:id` · หลังบ้าน `/admin/discord-gifts`

## เปิดร้านครั้งแรก

1. รัน migration `20270118000000_discord_gift_shop.sql` **ก่อน** deploy โค้ดชุดนี้
2. ผู้ดูแลสูงสุดเปิด `/admin/discord-gifts` ใส่ API Key (`dg_live_...`) ระบบลองคีย์ก่อนบันทึก และเก็บแบบเข้ารหัส
3. กด **ซิงก์สินค้า** ระบบคิดราคาปลีกให้ทุกระดับ ตรวจที่ **ราคาขายตามระดับ** ตั้งราคาเองหรือปิดขายบางระดับได้
4. เติมเครดิตตัวแทนที่เว็บ Nethinat แล้วกด **เปิดหน้าร้าน**
5. (ไม่บังคับ) ใส่ Webhook Secret และตั้ง URL ที่ Nethinat เป็น `https://<โดเมน-api>/api/webhooks/discord-gift`

ถ้าไม่เคยบันทึกจากหลังบ้าน ระบบใช้ env `DISCORD_GIFT_ENABLED`, `DISCORD_GIFT_API_KEY`, `DISCORD_GIFT_WEBHOOK_SECRET` แทน

## ราคา

`discord_gift_price()` ในฐานข้อมูลเป็นที่เดียวที่คิดราคา ใช้ทั้งหน้าร้านและตอนหักเงิน:
ราคาเฉพาะชิ้น → ราคาที่ร้านตั้งตามระดับ (ราคา Discord + ชิ้นเดี่ยว/บันเดิล) → ราคาอัตโนมัติ · ต่ำกว่าทุน/ซ่อน/เลิกขาย = ซื้อไม่ได้

- ปลีกอัตโนมัติ `discord_gift_auto_price()`: ทุน + 15% (อย่างน้อย 24 บาท) ลงท้ายด้วย 9 ไม่แพงกว่าราคาแนะนำของ Nethinat ถ้าราคานั้นยังมีกำไรถึง 24 บาท
- ส่งอัตโนมัติ `discord_gift_auto_reseller()`: ทุน + 6% (อย่างน้อย 10 บาท) ปัดขึ้นทีละ 5 ใช้กับสมาชิก role `reseller` (ตั้งที่หน้าลูกค้าในหลังบ้าน) ไม่แพงกว่าราคาปลีกเสมอ
- ลูกค้าทั่วไปไม่เห็นราคาส่ง: API ส่งราคาส่งให้ตัวแทนเท่านั้น

ราคาส่งดึงใหม่ทุก 5 นาที (cron) และเมื่อมีคนเปิดหน้าร้านหรือซื้อโดยข้อมูลเก่ากว่า 10 นาที ราคาอัตโนมัติเปลี่ยนตามทันที ส่วนราคาที่ตั้งเองไม่ถูกแก้

## เส้นทางเงิน

1. ก่อนหักเงิน: ราคาต้องตรวจไม่เกิน 10 นาที บอทออนไลน์ และเครดิตตัวแทนพอจ่ายทุน ไม่ผ่าน = ไม่หักเงิน
2. `buy_discord_gift()` หักกระเป๋าและเข้าคิวในธุรกรรมเดียว แล้วส่งคำสั่งทันทีหลังตอบลูกค้า
3. ใช้ `partner_ref` เดิม (`VZX-DG-<order id>`) ตลอด ผู้ให้บริการจึงไม่ตัดเครดิตซ้ำ
4. ผู้ให้บริการปฏิเสธคำสั่ง**ครั้งแรก**ด้วยรหัสที่คู่มือระบุว่าไม่ตัดเครดิต → คืนเงินทันที · ไม่รู้ผล (เน็ตหลุด/5xx) → ถามสถานะต่อ ห้ามคืนเงินเอง
5. เกิน 30 นาที → `review` ระบบถามผลต่อทุก 10 นาทีจนครบ 48 ชม. แอดมินคืนเงินได้เมื่อผู้ให้บริการยืนยันว่าไม่มีบิล

ส่งมอบ/คืนเงินต้องผ่าน `settle_discord_gift()` เท่านั้น (กันคืนเงินซ้ำ) ลิงก์ของขวัญเข้ารหัส เห็นได้เฉพาะผู้ซื้อ

## ไฟล์

| ไฟล์ | หน้าที่ |
| --- | --- |
| `discord-gift-config.ts` | คีย์/สวิตช์ (หลังบ้านก่อน env) |
| `discord-gift-partner.ts` | ตัวเรียก Partner API |
| `discord-gift-catalog.ts` | ซิงก์สินค้า + รายการหน้าร้าน |
| `discord-gifts.ts` | ลูกค้าซื้อ/ดูสถานะ |
| `discord-gift-delivery.ts` | คิวส่ง + webhook |
| `discord-gift-admin.ts` | หลังบ้าน |
| `src/app/api/v1/discord-gifts/` | route ที่ทำงานต่อหลังตอบ (ซิงก์/ส่งของ/ถามผล) |

## API

- `GET /discord-gifts?kind=&category=&q=&sort=new|price-asc|price-desc|name&page=&skus=` หน้าละ 24 ชิ้น (`kind`: bundle, decoration, effect, nameplate, frame · `skus`: เจาะจงไม่เกิน 5 ชิ้น คั่นด้วย `,`)
- `POST /discord-gifts/orders` `{ sku, expected_satang, request_id }` · `GET /discord-gifts/orders/:id`
- `GET /admin/discord-gifts?q=&kind=&page=` · `PUT .../connection` (ผู้ดูแลสูงสุด) · `PUT .../tiers` · `PUT .../products` `{ sku, mode: tier|own|hidden, sale_satang? }`
- `POST .../sync` · `POST .../orders/:id/recheck` · `POST .../orders/:id/refund`
- cron: `discord-gift-catalog`, `discord-gift-delivery` ทุก 5 นาที (`.github/workflows/cron.yml`)

## ห้องลองสวม

- รูป ชื่อ และข้อความที่ลูกค้าใส่อยู่ในเบราว์เซอร์เท่านั้น ไม่ถูกอัปโหลดและไม่ติดไปกับลิงก์แชร์
- ลิงก์แชร์ `/discord-gifts?try=<sku>,<sku>` เปิดชุดเดิม ชิ้นที่เลิกขายแล้วจะไม่ถูกใส่
- ซื้อทั้งชุด = ยืนยันครั้งเดียว แล้วหน้าเว็บสั่ง `POST /discord-gifts/orders` ทีละชิ้น (1 ชิ้น = 1 ออเดอร์ = 1 ลิงก์ของขวัญ) ชิ้นไหนไม่ผ่านจะหยุด ไม่สั่งชิ้นที่เหลือ
