# ช่องทางขาย (Channels): ร้านค้า / เติมเงิน / เติมเกม / ขายฟอนต์

> ไฟล์นี้เขียนไว้ให้เจ้าของร้านและ AI อ่าน ก่อนแก้หรือเพิ่มช่องทางขาย ให้อ่านไฟล์นี้ก่อนทุกครั้ง

## แนวคิด

หน้าเว็บมีหลาย "โหมด" (ช่องทางขาย) แอดมินเปิด/ปิดแต่ละโหมดได้ และเลือกได้ว่าโหมดไหนเป็นหน้าแรก
- ตั้งค่าที่หลังบ้าน: **/admin/settings/channels** (เก็บใน `store_settings` key `channels`)
- ค่าตั้ง `channels` มีรายการเมนูที่แอดมินเลือก + เรียงเองด้วย: `header_tabs` (แท็บหัวเว็บคอม, สูงสุด 12) และ `home_chips` (ปุ่มลัดใต้แบนเนอร์ร้านแน่น, สูงสุด 20)
  เก็บเป็น id ลิงก์ (ไม่ซ้ำ) จาก `varinzxify-client/src/lib/nav-links.ts` · ไม่ตั้ง = ค่าเริ่มต้นของหน้าเว็บ · ช่องทาง/ฟังก์ชันที่ปิดอยู่ หน้าเว็บข้ามให้เอง
- ช่องทางที่ปิดอยู่จะหายจากเมนู หน้าของช่องทางนั้นตอบ 404 และ API ของช่องทางตอบ 403 `feature_disabled`
- ถ้าเลือกหน้าแรกเป็นช่องทางอื่น (เช่น เติมเกม) คนที่เข้า `/` จะถูกพาไปหน้านั้น
  ถ้าช่องทางที่เลือกถูกปิด ระบบกลับไปใช้หน้าร้านปกติเอง

**เติมเกมและขายฟอนต์ไม่มีตารางแยก** ทั้งสองใช้ระบบสินค้าเดิม แค่กรองตามชนิดสินค้า (`products.kind`):
ตะกร้า ชำระเงิน คูปอง ส่งของ รีวิว และสต๊อกจึงใช้ได้ทันที ไม่ต้องเขียนใหม่

| ช่องทาง (key) | หน้าเว็บ | ชนิดสินค้า | เริ่มต้น | ทำงานด้วย |
| --- | --- | --- | --- | --- |
| `shop` ร้านค้า | `/products` | ทุกชนิด | เปิด | ระบบสินค้าเดิม |
| `topup` เติมเงิน | `/topup` | – | เปิด | กระเป๋าเงิน (`modules/wallet`) ถ้าปิดระบบกระเป๋าเงินใน "เปิด/ปิดระบบ" ช่องทางนี้จะปิดตาม |
| `games` เติมเกม | `/games` | `game` | เปิด | สินค้าที่ต้องกรอก UID ส่งของด้วยคลังหรือผู้ให้บริการ (`orders/game-delivery.ts`) |
| `fonts` ขายฟอนต์ | `/fonts` | `font` | ปิด | ร้านฟอนต์ + ใบอนุญาต PDF/หน้าตรวจสอบ ดู [fonts/README.md](../fonts/README.md) (แพ็กเกจที่ไม่ตรงประเภทสิทธิ์ยังส่งทางอีเมลได้) |
| `line-stickers` สติกเกอร์ LINE | `/line-stickers` | – | เปิด | แคตตาล็อกที่แอดมินยืนยัน จ่ายด้วยกระเป๋าเงินและส่งผ่าน [Nethinat](../line-stickers/README.md) |

วิธีให้สินค้าไปโผล่ในช่องทาง: ในหลังบ้าน แก้สินค้า แล้วเลือก "ประเภท" เป็น เกม หรือ ฟอนต์
(ตั้งประเภทของหมวดหมู่ให้ตรงด้วยได้ที่ /admin/r/categories)

## ไฟล์ที่เกี่ยวข้อง

| ไฟล์ | หน้าที่ |
| --- | --- |
| `channel.registry.ts` | ทะเบียนช่องทางทั้งหมด (key, หน้า, ชนิดสินค้า, เปิดเป็นค่าเริ่มต้นไหม, endpoint) |
| `channel.service.ts` | คำนวณช่องทางที่เปิด, หน้าแรก, ดึงสินค้าของช่องทาง |
| `channel.controller.ts` | endpoint `/api/v1/channels` |
| `../settings/dtos/settings.dto.ts` | รูปแบบค่าตั้ง `channels` (ตรวจด้วย zod) |
| `supabase/migrations/20261214000*_channels*.sql` | ชนิดสินค้า `font` และค่าตั้งเริ่มต้น |
| `varinzxify-client/src/lib/channels.ts` | ฝั่งหน้าเว็บ: ชื่อไทย ไอคอน เมนู หน้าแรก |
| `varinzxify-client/src/components/features/channels/` | หน้าแคตตาล็อกของช่องทาง และหน้าเติมเงิน |
| `varinzxify-client/src/components/features/admin/channels-editor.tsx` | หน้าตั้งค่าในหลังบ้าน |

## API สำหรับเชื่อมกับระบบอื่น

ทุก endpoint อยู่ใต้ `/api/v1` ตอบเป็น JSON แบบ `{ "data": ..., "meta"?: ... }` และถ้าผิดพลาดตอบเป็น `{ "error": { "code", "message" } }`
endpoint ที่ต้องเข้าระบบ ให้ส่ง `Authorization: Bearer <access token ของ Supabase>`

### ช่องทาง (สาธารณะ)
- `GET /channels`: ช่องทางที่เปิดอยู่และโหมดหน้าแรก
  ```json
  { "data": { "home": "shop", "items": [{ "key": "games", "label": "เติมเกม", "href": "/games", "kind": "game", "api": ["..."] }] } }
  ```
- `GET /channels/games/products?page=1&pageSize=24&sort=popular&q=&category=`: สินค้าเติมเกม
- `GET /channels/fonts/products?...`: สินค้าฟอนต์ (query เหมือน `GET /products`)

### ร้านค้า / เติมเกม / ฟอนต์ (ใช้ endpoint สินค้าเดิม)
- `GET /products?kind=game|font|app`: รายการสินค้า กรองตามชนิดได้
- `GET /products/:slug`: รายละเอียดสินค้าและแพ็กเกจ (variants)
- `GET /categories`: หมวดหมู่ (มี `kind` บอกชนิด)
- `POST /cart`: ใส่ตะกร้า `{ variant_id, quantity, player_uid?, player_server? }` (เกมต้องส่ง `player_uid`)
- `POST /orders`: สั่งซื้อจากตะกร้า · `GET /orders/:id/payment-status`: สถานะชำระเงิน
- `POST /orders/lookup`: ค้นหาคำสั่งซื้อด้วยเลขออเดอร์และอีเมล

### เติมเงิน (ต้องเข้าระบบ)
- `GET /wallet`: ยอดเงินคงเหลือ ประวัติ และรายการเติมล่าสุด
- `GET /wallet/topups/methods`: ช่องทางเติมอัตโนมัติที่เปิด (PromptPay / TrueMoney)
- `POST /wallet/topups/online`: เริ่มเติมอัตโนมัติ · `POST /wallet/topups/online/:id/status`: ตรวจสถานะ
- `POST /wallet/topups/upload` → อัปโหลดสลิปไปยัง URL ที่ได้ → `POST /wallet/topups` `{ amount_satang, storage_path }`: เติมด้วยสลิป (แอดมินตรวจ)

### หลังบ้าน (ต้องเป็นทีมงานที่มีสิทธิ์)
- `GET|PUT /admin/settings/channels`: อ่านหรือแก้ค่าตั้งช่องทาง (สิทธิ์ `settings.manage`)
- `GET /admin/game-delivery`: คิวส่งของเกม · `GET|POST /admin/wallet/topups[/review]`: ตรวจรายการเติมเงิน

## เพิ่มช่องทางใหม่ (เช่น ขายคอร์สเรียน)

1. ถ้าเป็นสินค้าชนิดใหม่: สร้าง migration ใหม่ (แยกไฟล์) `alter type public.product_kind add value if not exists 'course';`
   แล้วเพิ่ม `'course'` ใน `PRODUCT_KINDS` (`channel.registry.ts`), `ProductKind` (`database/types.ts`)
   และตัวเลือกประเภทใน `admin/resources.ts` (categories) กับฟอร์มสินค้าฝั่งเว็บ (`product-editor.tsx`)
2. เพิ่ม 1 รายการใน `CHANNELS` (`channel.registry.ts`) และ key ใน `CHANNEL_KEYS`
3. เพิ่มช่อง boolean ใน `settingSchemas.channels` (`.default(false)` เพื่อไม่ให้ร้านเดิมเปลี่ยน)
4. ฝั่งหน้าเว็บ: เพิ่ม 1 รายการใน `varinzxify-client/src/lib/channels.ts`
   แล้วสร้างหน้า `src/app/(main)/<หน้า>/page.tsx` ที่เรียก `<ChannelCatalog channel="..." />` (3 บรรทัด)
5. เทสต์: เพิ่มกรณีใน `src/database/local/local-supabase.spec.ts` (หัวข้อ "channels")

ช่องทางที่ไม่ใช่แคตตาล็อก (แบบเติมเงิน) ให้ทำ module ของตัวเองใน `src/modules/<ชื่อ>/` (controller + service + README)
แล้วใส่ endpoint ไว้ในช่อง `api` ของทะเบียน เพื่อให้ `GET /channels` บอกระบบอื่นได้ว่าต้องเรียกที่ไหน
