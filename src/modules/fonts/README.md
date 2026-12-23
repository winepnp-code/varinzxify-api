# ร้านขายฟอนต์ + ใบอนุญาต (fonts)

> สำหรับเจ้าของร้านและ AI · อ่านก่อนแก้ระบบฟอนต์ · ช่องทางขายดู `../channels/README.md`

## แนวคิด
- ฟอนต์ยังเป็นสินค้าเดิม `products.kind = 'font'` → ตะกร้า คูปอง ชำระเงิน รีวิว ใช้ระบบเดิมทั้งหมด (ห้ามสร้างตะกร้าใหม่)
- **ประเภทสิทธิ์** (Personal / Commercial / Freelance / Company / Company & Organization / Webfont) ตั้งกลางครั้งเดียวที่ `/admin/r/font_license_tiers`
  - ปิดประเภทสิทธิ์แล้ว ราคาหน้าร้านจะไม่นับแพ็กเกจนั้น ลูกค้าที่ใส่ไว้ในตะกร้าจะสั่งซื้อไม่ได้จนกว่าจะนำออกหรือร้านเปิดสิทธิ์อีกครั้ง การเปิดกลับคงสวิตช์รายฟอนต์และใบอนุญาตที่ซื้อไว้เดิม
  - ลง migration `20270117000000_font_tier_availability.sql` เพื่อตรวจสถานะซ้ำตอนบันทึกออเดอร์ หากร้านปิดสิทธิ์ระหว่างชำระเงิน
- **ราคาแยกต่อฟอนต์** = แพ็กเกจ (variants) ของสินค้า: "รหัสตัวเลือก" (`code`) ตรงกับ `font_license_tiers.code` → ขายเป็นใบอนุญาตประเภทนั้น
  แพ็กเกจต้องเป็นโหมดส่ง `manual` ไม่จำกัดสต๊อก · หน้า `/admin/fonts/[id]` ตั้งราคาเป็นตารางต่อสิทธิ์ (เอาติ๊กออก = ปิดแพ็กเกจ ไม่ลบ)
  ถ้าไม่มีใบอนุญาตให้เลือก หน้าฟอนต์จะแสดงแพ็กเกจ `manual` ที่รหัสไม่ตรงกับประเภทสิทธิ์ใดเลย เพื่อให้ซื้อแบบส่งอีเมลได้ (`confirm_font_email_sent`) ประเภทสิทธิ์ที่ปิดไว้จะไม่ถูกนำมาขายทางอีเมล
- **เครือ** = หมวด `categories.kind = 'font'` (สีวงกลม `color`) · **แท็ก** = `font_details.tags`
- **ชุดฟอนต์** = สินค้าฟอนต์ที่ `font_details.is_bundle = true` + รายการใน `font_bundle_items` · ซื้อชุด = ได้ใบอนุญาตทุกฟอนต์ในชุด
  - เลือกฟอนต์เดี่ยวในร้าน 1–100 ตัว ห้ามเลือกตัวเอง ชุดอื่น หรือฟอนต์ที่เก็บถาวร นำฟอนต์ออกจากชุดอื่นก่อนเปลี่ยนเป็นชุด
  - ลง migration `20270116000000_font_bundle_save.sql` ก่อนอัปเดต API โดย `GET /admin/fonts` ใช้ `font_bundle_stock` นับสมาชิกและตรวจไฟล์ ส่วน `PUT /admin/fonts/products/:id` เรียก `save_font_details` ตรวจและบันทึกข้อมูลกับสมาชิกในธุรกรรมเดียว
  - ถ้าสมาชิกถูกเก็บถาวรจนไม่เหลือฟอนต์เดี่ยว หน้าสต๊อกจะแจ้งว่าชุดว่าง หากสมาชิกยังไม่มีไฟล์ขาย ให้อัปไฟล์ในหน้าฟอนต์เดี่ยวนั้น
  - ชี้เมาส์หรือโฟกัสป้าย “ชุดยังไม่มีฟอนต์” หรือ “ไม่มีไฟล์ขาย” เพื่ออ่านวิธีแก้ แตะหรือคลิกเพื่อไปยังส่วนที่ต้องแก้ ลิงก์อัปโหลดของสมาชิกเปิดแท็บใหม่เพื่อรักษารายการที่เลือกไว้

## หลังบ้าน: จัดการฟอนต์ที่เดียว (เมนู "ร้านฟอนต์ · ใบอนุญาต")
- `/admin/fonts` สต๊อกฟอนต์: ทุกฟอนต์/ชุด + พร้อมขายไหม ขาดอะไร (`file` ไม่มีไฟล์ขาย · `price` ไม่มีราคา · `draft` ยังไม่เปิดขาย · `bundle_fonts` ชุดว่าง · `preview` ไม่มีตัวอย่าง = แค่เตือน)
- `/admin/fonts/new` → `/admin/fonts/[id]`: ข้อมูล + ราคาตามสิทธิ์ + ไฟล์ฟอนต์ + ใบอนุญาตล่าสุด ในหน้าเดียว
- ฟอนต์ไม่โผล่ในรายการ "สินค้า" ทั่วไปแล้ว · เปิด `/admin/products/<ฟอนต์>` = พาไปหน้าใหม่
- **หน้าราคากลาง** `/admin/fonts/prices`: กรอกทุกประเภทในหน้าเดียว → `GET/PUT /admin/fonts/central/prices` (`centralPrices` ใน font.prices.ts) บันทึกแล้ว sync ทุกฟอนต์ทันที
- **ราคากลาง** (`font.prices.ts` ← migration `20270115000000_font_tier_default_prices.sql`): ตั้งราคา/ราคาเต็มครั้งเดียวต่อประเภทที่ `/admin/r/font_license_tiers`
  - ฟอนต์ใหม่ขายทุกประเภทที่มีราคากลางเอง (กรอกแค่ชื่อ + เครือ) · ติ๊กออกรายฟอนต์ได้ (`off_tiers` → แพ็กเกจปิดไว้)
  - แก้ราคากลาง/เปิดประเภท → `syncTierPrices()` (afterSave ใน admin/crud.service.ts) อัปเดตทุกฟอนต์ที่ `font_details.custom_prices = false` ทันที (ไม่แตะเปิด/ปิด)
  - สวิตช์ "ตั้งราคาเอง" (`custom_prices = true`, เช่น ชุดฟอนต์) = ใช้ `prices` ของฟอนต์นั้น ไม่เปลี่ยนตาม · ชุดฟอนต์เดิมถูกตั้งเป็นราคาเองตอน migrate

## หลังจ่ายเงิน
1. `orders/order.fulfillment.ts` `afterOrderPaid()` → `fontService.issueForOrder()` → ฟังก์ชันฐานข้อมูล `issue_font_licenses()`
   (เรียกซ้ำได้ ไม่ออกใบซ้ำ · `/fonts/licenses` เรียกเก็บตกให้อีกรอบ)
2. ได้เลขใบ `VZF-ปปปป-NNNNNN` + `verify_token` (สุ่ม 64 hex) + เก็บเงื่อนไข ณ วันซื้อใน `tier_snapshot`
3. ทุกฟอนต์ในรายการมีไฟล์ขายแล้ว → รายการเป็น "ส่งแล้ว" (`delivery_note = font_license_issued`) · ยังไม่มีไฟล์ = ใบออกแล้วแต่รอ
   แอดมินอัปไฟล์ขายเมื่อไร `attach()` ปิดรายการที่รอให้เอง
4. สร้างใบอนุญาต PDF ไว้ล่วงหน้าทันทีที่ออกใบ (`preparePdfs`, พังก็ข้าม → สร้างตอนกดโหลดแทน)
   ลูกค้ากด "ดาวน์โหลดฟอนต์ + ใบอนุญาต" ปุ่มเดียวได้ 2 ไฟล์ (`/files`) หรือกดแยกทีละไฟล์ ที่ `/account/fonts` (QR ในใบ → `/fonts/verify/<token>`)
5. ซื้อแบบไม่เข้าระบบ (guest): ใบผูกกับอีเมล · เปิดคลังฟอนต์ด้วยบัญชีที่**ยืนยันอีเมลแล้ว**และอีเมลตรงกัน → ผูกให้บัญชีนั้นเอง
6. ชื่อบนใบ/หน้าตรวจสอบ: ชื่อผู้ถือที่ลูกค้าตั้ง → ชื่อโปรไฟล์ (ถ้าไม่ใช่หน้าอีเมล) → อีเมลแบบปิดบัง · หน้าสาธารณะไม่ส่งอีเมลเต็ม

## แนะนำ / ขายดี / โปรจับคู่ (เฉพาะหน้า /fonts)
- **แนะนำ** = `font_details.featured` · **ขายดี** = ปักหมุด `font_details.bestseller` ก่อน แล้วเรียงตาม `sold_count` (แอดมินติ๊กที่หน้าแก้สินค้าฟอนต์) · ไม่ใช้ `products.is_featured` เลยไม่กระทบหน้าร้านค้าทั่วไป
- **โปร** = ตาราง `font_deals` (`/admin/r/font_deals`): ซื้อฟอนต์คนละตัว สิทธิ์ `tier_code` ครบ `qty` ตัว → ราคารวม `deal_price_satang` หรือ ลด `discount_percent` %
  - คิดในฐานข้อมูลเท่านั้น: `font_deal_discount(p_items)` ← `place_order()` (ก่อน VIP/คูปอง) และตะกร้า (`CartView.font_deal`) · ยอดเก็บที่ `orders.font_deal_satang`
  - ไม่รวมชุดฟอนต์และบรรทัดอัปเกรด · ฟอนต์เดียวกันหลายชิ้นนับ 1 · เรียงราคาแพง→ถูก แล้วเลือกโปรที่ลดได้มากสุดทีละกลุ่ม
  - `GET /fonts/home` ได้ `deals` (โปรที่เปิดอยู่) · `GET /fonts/items/:slug` ได้ `deals` ที่ฟอนต์นั้นร่วมได้
  - ทั้ง 2 จุดได้ `flash_sale_ends_at` = เวลาจบ Flash Sale ของร้าน (โปรโมชัน kind `flash_sale` ตัวเดียวกับหน้าแรก) → นับถอยหลังหัวข้อ HOT "ดีลพิเศษ" · ไม่มี Flash Sale ใช้วันจบโปรฟอนต์ที่เร็วสุดแทน
  - migration `20270112000000_font_deals.sql`

## แบนเนอร์โปร (สไลด์บนสุดหน้า /fonts เท่านั้น)
- ตาราง `font_banners` (`/admin/r/font_banners`, สิทธิ์ `content.manage`): หัวข้อ, รูปประกอบ (4:3), `product_slug` ของฟอนต์/ชุดฟอนต์, `tier_code`, ป้ายมุม, ข้อความปุ่ม, สีการ์ด (pastel token), ช่วงเวลา
- `GET /fonts/home` ได้ `banners`: ราคาของสิทธิ์ที่เลือก (ว่าง = สิทธิ์แนะนำ → ถูกสุด) · ราคาเต็มของชุด = ผลรวมราคาฟอนต์ในชุดสิทธิ์เดียวกัน · `saving_satang` = ส่วนต่าง
- สินค้าไม่เจอ/ปิดขาย = ไม่แสดงแบนเนอร์นั้น · หัวข้อแสดงด้วยไฟล์ตัวอย่างของฟอนต์ (ชุด = ตัวแรกในชุด) · ราคาจริงยังคิดที่ `place_order()` เหมือนเดิม
- migration `20270113000000_font_banners.sql` · หน้าเว็บ `components/features/fonts/font-banner.tsx`

## อัปเกรดสิทธิ์ (จ่ายแค่ส่วนต่าง)
- คลังฟอนต์ปุ่ม "อัปเกรดสิทธิ์" → `GET /fonts/licenses/:id/upgrades` (ประเภทที่ rank สูงกว่า + ราคาส่วนต่าง) → `POST /cart { variant_id, upgrade_license_id }`
- ราคา = max(0, ราคาสิทธิ์ใหม่ตอนนี้ − `paid_satang` ของใบเดิม) คิดในฐานข้อมูล `font_upgrade_price()` ทั้งตอนแสดงตะกร้าและใน `place_order()` (ห้ามเชื่อราคาจากหน้าเว็บ)
- เงื่อนไข: สมาชิกเท่านั้น · ใบเป็นของผู้ซื้อและยัง active · แพ็กเกจเป็นของฟอนต์เดียวกัน · ประเภทใหม่ต้องสูงกว่า (`font_upgrade_lower`) · บรรทัดละ 1 ใบ
- จ่ายแล้ว `issue_font_licenses()` ออกใบใหม่ (`upgraded_from`, ยอดสะสม = ใบเดิม + ส่วนต่าง, ชื่อผู้ถือยกมา) และใบเดิมเป็น `upgraded` (`upgraded_to`) → โหลดไฟล์ด้วยใบเดิมไม่ได้ หน้าตรวจสอบขึ้น "อัปเกรดแล้ว"
- migration `20270110000000_font_license_upgrade.sql` (ช่อง `cart_items/order_items.font_upgrade_from`)

## ไฟล์ใน Storage
| bucket | สาธารณะ | ใช้ทำอะไร |
| --- | --- | --- |
| `font-previews` | ✅ | ไฟล์ตัวอย่างให้ "ทดลองพิมพ์" — **ใครก็โหลดได้** ควรอัปไฟล์ตัวอย่าง/ตัดอักษรบางส่วน ไม่ใช่ไฟล์ขาย |
| `font-files` | ❌ | ไฟล์ขายจริง (.ttf .otf .woff .woff2 .zip ≤ 50MB) โหลดผ่าน signed URL 5 นาทีของเจ้าของใบที่ยังใช้ได้เท่านั้น |
| `font-licenses` | ❌ | ใบรับรอง PDF (`license-pdf.ts`, ฟอนต์ Sarabun) |

ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (`font-file.ts`) ไม่ตรง = ลบทิ้ง + security log

**ไฟล์ตัวอย่างแยกน้ำหนัก** (migration `20270111000000_font_preview_weights.sql`): ช่อง `preview` (ปกติ → `preview_path`), `preview_thin` (บาง → `preview_thin_path`), `preview_bold` (หนา → `preview_bold_path`)
- หน้าฟอนต์ได้ `preview_weights: { thin, bold }` → กล่องทดลองพิมพ์แสดงปุ่มเฉพาะน้ำหนักที่มีไฟล์ (มีน้ำหนักเดียว = ไม่แสดงปุ่ม)
- ลบไฟล์น้ำหนักหนึ่ง: `POST /admin/fonts/products/:id/remove-preview { slot }`

**ย่อไฟล์ตัวอย่างอัตโนมัติ** (`font-subset.ts`, ไลบรารี `subset-font` = HarfBuzz WASM): ตอน `attach()` ไฟล์ตัวอย่างถูกตัดเหลือเฉพาะอักษรไทย/อังกฤษ/ตัวเลข/เครื่องหมาย (`PREVIEW_CHARS`) แล้วแปลงเป็น .woff2 (Sarabun 88 KB → 15.5 KB)
- อัปไฟล์ขายก่อนและยังไม่มีตัวอย่าง → สร้างตัวอย่างจากไฟล์ขายให้เลย (ยกเว้น .zip) · ไฟล์ขายไม่ถูกแก้ ลูกค้าได้ไฟล์เต็ม
- ย่อไม่ได้ (ไฟล์แปลก) → ใช้ไฟล์ที่อัปมาตามเดิม + log `font_preview.subset_failed`
- `attach` ตอบ `preview: { before, after }` ให้หน้าแอดมินบอกขนาด · `next.config.ts` ห้าม bundle แพ็กเกจนี้และแนบไฟล์ WASM ตอน deploy

## API (ใต้ `/api/v1`)
| เมธอด | เส้นทาง | สิทธิ์ | หมายเหตุ |
| --- | --- | --- | --- |
| GET | `/fonts/home` | สาธารณะ | `{ families, tags, fonts, tiers }` การ์ดทุกฟอนต์ (หน้าเว็บกรอง/ค้นเอง) · ช่องทาง fonts ปิด = 403 |
| GET | `/fonts/items/:slug` | สาธารณะ | ข้อมูลหน้าฟอนต์มี `product` (แบบ `/products/:slug`), `licenses` (แพ็กเกจที่ตรงประเภทสิทธิ์), `email_variant_ids` (แพ็กเกจส่งอีเมล), `bundle_fonts`, `in_bundles`, `family_fonts` |
| GET | `/fonts/verify/:token` · `/fonts/verify?no=VZF-…` | สาธารณะ (rate จำกัด) | `{ license_no, status: active\|upgraded\|revoked, font_name, tier_name, holder_name, issued_at, revoked_at, upgraded_to }` ไม่มีอีเมล |
| GET | `/fonts/licenses` | ลูกค้า | คลังฟอนต์ของฉัน (+ออกใบที่ค้าง) |
| GET | `/fonts/licenses/:id/upgrades` | เจ้าของใบ | `[{ variant_id, tier, upgrade_satang }]` ตัวเลือกอัปเกรด (ใบที่ไม่ active = `[]`) |
| PATCH | `/fonts/licenses/:id/holder` | เจ้าของใบ | `{ holder_name }` ชื่อบุคคล/บริษัทบนใบ ตั้งได้ครั้งเดียว (ครั้งที่ 2 = 409) |
| GET | `/fonts/licenses/:id/download` | เจ้าของใบ | `{ url, filename, expires_in: 300 }` · ยังไม่มีไฟล์ 422 `font_file_pending` · ถูกเพิกถอน 403 |
| GET | `/fonts/licenses/:id/certificate` | เจ้าของใบ | ลิงก์ PDF 5 นาที |
| GET | `/fonts/licenses/:id/files` | เจ้าของใบ | `{ font:{url,filename}, certificate:{url,filename}, expires_in }` ปุ่มเดียวได้ 2 ไฟล์ · เงื่อนไขเดียวกับ download · นับดาวน์โหลด 1 ครั้ง |
| GET | `/admin/fonts?q=&filter=all\|ready\|not_ready\|bundle\|draft&page=` | `products.manage` | สต๊อกฟอนต์ `{ items, summary, meta }` |
| POST · PUT | `/admin/fonts` · `/admin/fonts/:id` | `products.manage` | `{ name, slug?, category_id, short_description?, description?, status, prices:[{ tier_code, sale_price_satang, original_price_satang? }] }` → `{ id, slug }` |
| GET·PUT | `/admin/fonts/products/:id` | `products.manage` | ข้อมูลฟอนต์ (ชนิดไฟล์, แอปที่ใช้ได้, แท็ก, ข้อความตัวอย่าง, ชุด + ฟอนต์ในชุด) |
| POST | `/admin/fonts/products/:id/upload` → `/attach` | `products.manage` | `{ slot: preview\|preview_thin\|preview_bold\|file, ext }` ขอลิงก์อัปโหลด → อัปตรงไป Storage → `{ slot, path, file_name? }` |
| GET | `/admin/fonts/licenses?q=` | `orders.manage` | ค้นด้วยเลขใบ/อีเมล |
| POST | `/admin/fonts/licenses/:id/revoke` | `orders.manage` | `{ reason }` เพิกถอน |

## เทสต์
- `font.spec.ts` ชนิดไฟล์ + PDF ที่มีอีโมจิ
- `database/local/local-supabase.spec.ts` "issues font licenses once…" flow ทั้งระบบ · "upgrades a font license…" อัปเกรดจ่ายส่วนต่าง
