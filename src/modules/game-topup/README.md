# ช่องทางเติมเกม (game-topup) ผ่าน wePAY

> สำหรับเจ้าของร้านและ AI · แผนต่อยอดอยู่ที่ `docs/ROADMAP.md` หัวข้อ 2.5

## ภาพรวม
ลูกค้าเลือกเกม → เลือกแพ็กเกจ → กรอก UID (+ เซิร์ฟเวอร์/โซน) → ยืนยัน → **จ่ายด้วยยอดเงินในกระเป๋าทันที**
→ ระบบส่งรายการให้ wePAY → wePAY แจ้งผลกลับ (webhook) → **สำเร็จ = ส่งมอบ** / **ล้มเหลว = คืนเงินเข้ากระเป๋าอัตโนมัติ**

ไม่มีตะกร้า/ชำระเงินแยก ใช้ระบบเดิมทั้งหมด (กติกา CLAUDE.md ข้อ 3):
- เกม 1 เกม = สินค้า `kind = 'game'` · แพ็กเกจ = variant โหมด `provider`
- `provider_sku` = `wepay.gtopup.<รหัสเกม>.<ราคาทุนบาท>` เช่น `wepay.gtopup.ROV-M.90` (wePAY แยกแพ็กเกจด้วยราคา)
- คำสั่งซื้อผ่าน `place_order` เดิม (ส่งธง `provider_live`) · คิว `game_delivery_jobs` เดิม

## จ่ายบิล (billpay) — เพิ่ม 2026-12-20
- หน้าร้าน `/bills` (ช่องทาง `bills` ปิดเริ่มต้น) · หลังบ้านแท็บ "จ่ายบิล" ที่ `/admin/game-topup?tab=billpay`
- เปิดเฉพาะ `BILL_ALLOWED` ใน `wepay.client.ts`: ไฟฟ้า (MEA/PEA) · มือถือรายเดือน/เน็ตบ้าน/โทรศัพท์บ้าน · ทีวี · บัตรทางด่วน
  ไม่เปิดบัตรเครดิต/สินเชื่อ/ประกัน/ภาษี/ตัวแทนเติมเงิน (เสี่ยงฟอกเงิน) · บิลที่ wePAY บังคับบาร์โค้ด (ประปา) ถูกกรองออกเอง
- สินค้า 1 ชิ้นต่อบิล (`kind = 'bill'`) แพ็กเกจเดียว sku `wepay.billpay.<รหัส>.0` · ราคาแพ็กเกจ = **ค่าบริการ** (ค่าธรรมเนียม wePAY + กฎกำไร ค่าเริ่มต้น +10 บาท)
- ลูกค้ากรอกเลขอ้างอิง (ref1–3 ตามบิล) + ยอดบิล → `POST /game-topup/orders` `{ variant_id, bill_amount, bill_ref1, bill_ref2?, bill_ref3?, idempotency_key }`
  - ตรวจที่ `checkBillInput()` + `place_order` ตรวจยอด min/max ซ้ำจาก `game_topup_games.bill`
  - ยอดหัก = ยอดบิล + ค่าบริการ · VIP/คูปองลดเฉพาะค่าบริการ · ref1 เก็บใน `player_uid` · ยอด/ref2/ref3 ใน `order_items.bill_amount_satang / bill_refs`
  - ไม่ขายผ่านตะกร้า (`providerSellable` = false)
- ส่ง wePAY: `type=billpay`, `pay_to_amount` = ยอดบิล, `pay_to_ref1`, `pay_to_ref2/3`
  ⚠ ชื่อช่อง ref2/ref3 **ยังเดาตามแบบ pay_to_ref1** (ไม่มีเอกสาร) → แก้ที่ `BILL_REF_FIELDS` จุดเดียว · **ลองจ่ายบิลจริง 1 รายการก่อนเปิดช่องทาง**
- ผลสำเร็จ/ล้มเหลว/คืนเงินเต็ม ใช้คิวและ `settle_game_delivery` เดิม (ข้อความ "จ่ายบิล…")

## ไฟล์
| ไฟล์ | หน้าที่ |
| --- | --- |
| `wepay.client.ts` | เรียก API wePAY (ยอดเงิน, สั่งเติม, ถามผล, รายชื่อเกม) + ความหมายรหัสตอบกลับ + ตรวจรูปแบบ UID |
| `game-topup.rules.ts` | รูปแบบ provider_sku, ค่าตั้ง `game_topup`, ขายได้ไหม, ตรวจ UID ก่อนรับเงิน |
| `game-provider.ts` | ขั้นตอนส่ง/ถามผลกับ wePAY ต่องาน 1 ชิ้น (คิวเรียก) |
| `../orders/game-delivery.ts` | คิวส่งของ: หยิบงาน → ผู้ให้บริการ → `settle_game_delivery` |
| `wepay-balance.ts` | cron `wepay-balance` ทุกชั่วโมง: ยอด wePAY ต่ำกว่า `game_topup.low_balance_baht` → แจ้งในเว็บ + Telegram วันละครั้ง |
| `game-topup.report.ts` | รายงานกำไร/ทุน/คืนเงินรายวัน (ฟังก์ชันฐานข้อมูล `game_topup_report`) |
| `supabase/migrations/20270103000000_game_topup_phase2.sql` | แจ้งงานค้างตรวจ (trigger), สวิตช์ Telegram ใหม่, `low_balance_baht`, `game_topup_report()` |
| `wepay.callback.ts` | webhook `POST /api/webhooks/wepay?key=…` |
| `game-topup.service.ts` / `game-topup.controller.ts` | API ช่องทางเติมเกม + หลังบ้าน |
| `supabase/migrations/20261216000000_game_topup.sql` | ตาราง `game_topup_games`, `provider_callbacks`, ฟังก์ชัน `settle_game_delivery`, `claim_game_delivery(p_live)` |

## ราคาตัวแทน (ลูกค้าบทบาท reseller)
- ตั้งที่กฎกำไร ช่อง "กำไรจากตัวแทน" (`agent_markup_percent` / `agent_markup_baht`) · ว่างทั้งคู่ = ตัวแทนจ่ายราคาปลีก
- ราคาตัวแทน = ทุนจริง + กำไรตัวแทน ไม่เกินราคาปลีก ไม่ต่ำกว่าทุน → `agentPrice()` เก็บใน `product_variants.reseller_price_satang` (นำเข้า/ซิงก์เขียนทับเสมอ)
- ตัดเงินที่ `place_order` → `topup_agent_price()` · ไม่ลด VIP/คูปองซ้ำ · จ่ายบิลไม่มีราคาตัวแทน
- เติมเงินมือถือ (mtopup): ปลีก = หน้าบัตร + 2 บาท · ตัวแทน = ทุน + 1 บาท
- **ไม่ลด VIP ทุกประเภทของ wePAY** (เกม มือถือ บัตร บิล · `20270120000000_vip_scope.sql`) คูปองยังใช้ได้
- รันไมเกรชัน `20270119000000_topup_agent_price.sql` ก่อนขึ้นโค้ด ไม่งั้นกฎกำไรอ่านไม่ได้

## API (ใต้ `/api/v1`)
| เมธอด | เส้นทาง | สิทธิ์ | หมายเหตุ |
| --- | --- | --- | --- |
| GET | `/game-topup/games` | สาธารณะ | `{ live, items: [{ slug, name, image, from_satang, packages }] }` |
| GET | `/game-topup/games/:slug` | สาธารณะ | แพ็กเกจ, `servers`, `needs_server`, `uid_hint` |
| POST | `/game-topup/orders` | ลูกค้า | `{ variant_id, player_uid, player_server?, coupon_code?, idempotency_key }` → 201 `{ order_id, order_no, status }` · UID ผิดรูปแบบ 422 · ยังไม่เปิด 422 · ยอดเงินไม่พอ = ยกเลิกคำสั่งซื้อ |
| GET | `/game-topup/orders/:id` | เจ้าของ | สถานะต่อรายการ `queued/processing/review/succeeded/refunded` · คนอื่น 404 |
| GET | `/admin/game-topup/provider` | orders.manage | ตั้งค่าครบไหม (`source`: env/admin), เปิดขายไหม, ยอดเงิน wePAY (ไม่เปิดเผยรหัสลับ) |
| GET | `/admin/game-topup/connection` | orders.manage | การเชื่อมต่อ: ชื่อผู้ใช้ (ปิดบางส่วน), `server_ip`, `current_ip` (IP ขาออกตอนนี้ · ผ่าน proxy ถ้าตั้ง), `ip_match`, `via_proxy`, `locked`, `can_edit` · ไม่คืนรหัสผ่าน |
| PUT | `/admin/game-topup/connection` | super_admin | `{ username, password, server_ip }` → เข้ารหัสเก็บ + **ล็อกทันที** · ล็อกอยู่ 409 `provider_locked` · ตั้งผ่าน env อยู่ 409 `managed_by_env` |
| POST | `/admin/game-topup/connection/unlock` | super_admin | `{ confirm: "ปลดล็อก" }` พิมพ์ผิด 400 · แจ้งเตือน super_admin ทุกคน + audit log |
| POST | `/admin/game-topup/connection/test` | orders.manage | เช็กยอดเงิน wePAY → `{ ok, balance_baht, message }` |
| GET | `/admin/game-topup/catalog` | products.manage | เกมทั้งหมดจาก wePAY + นำเข้าแล้วหรือยัง |
| POST | `/admin/game-topup/import` | products.manage | `{ company_id, category_id?, markup_percent?, status? }` ราคาขาย = ทุน × (1 + กำไร%) ปัดขึ้น · นำเข้าซ้ำ = อัปเดต/ปิดแพ็กเกจที่เลิกขาย |
| POST | `/admin/game-topup/jobs/:item` | orders.manage | `{ action: retry\|succeed\|refund, note? }` (ยืนยัน/คืนเงินต้องมีหมายเหตุ) |
| GET | `/admin/game-topup/report?days=30` | reports.financial | รายวัน (เวลาไทย, 1–90 วัน) แยก `game/mobile/card`: `succeeded, refunded, pending, revenue_satang, cost_satang, profit_satang, refunded_satang` + `totals`, `by_kind` · ไม่นับคำสั่งซื้อทดสอบ |
| GET | `/admin/game-delivery?recent=1` | orders.manage | คิวงาน (ไม่ส่ง recent = งานที่ยังไม่จบ) |
| POST | `/api/webhooks/wepay?key=SECRET` | wePAY | ตอบ `SUCCEED\|…` / `ERROR\|…` ตามเอกสาร wePAY |

## สถานะงาน และเงิน
| ผลจาก wePAY | ระบบทำ |
| --- | --- |
| `00000` รับรายการ | `processing` เก็บ transaction_id รอ webhook (ถามผลเองทุก ~1 นาทีถ้า webhook ไม่มา) |
| `30016` dest_ref ซ้ำ | รอผลรายการเดิม (ไม่ตัดเงินซ้ำ) |
| `100xx` ขัดข้อง / เน็ตหลุด | ลองใหม่ด้วย dest_ref เดิม |
| `200xx`, `30005/30006/30019/30020` ตั้งค่าร้าน/ยอด wePAY ไม่พอ | `review` ทีมงานแก้แล้วกด "ลองใหม่" |
| `300xx` อื่น (UID/แพ็กเกจผิด) | `refunded` คืนเงินเข้ากระเป๋าทันที |
| webhook / get_output `status=2` | `succeeded` ส่งมอบ + แจ้งเตือน |
| webhook / get_output `status=4` | `refunded` คืนเงินอัตโนมัติ (ครั้งเดียว) |
| รอเกิน `review_after_minutes` | `review` (ไม่คืนเงินเอง เพราะยังไม่รู้ผลจริง) |

**แจ้งเตือน (ระยะ 2):** งานเข้า `review` → แจ้งในเว็บทุกคนที่มี orders.manage (type `game_review`, ลิงก์ `/admin/game-delivery`) + Telegram `on_game_review` (เลขคำสั่งซื้อ + เหตุผล ไม่มี UID/เบอร์) · ยอด wePAY ต่ำ → type `wepay_balance` + Telegram `on_wepay_balance`

`settle_game_delivery()` ทำในธุรกรรมเดียว ล็อกแถว และงานที่จบแล้วไม่เปลี่ยนอีก → ไม่คืนเงิน/ส่งมอบซ้ำแม้ webhook มาหลายครั้ง

## ความปลอดภัย
- รหัส wePAY มาจาก 2 ทาง (`wepay.credentials.ts`): env ฝั่ง API (ล็อกถาวร มาก่อน) หรือเจ้าของตั้งในหลังบ้าน → ตาราง `provider_credentials` (รหัสผ่าน/รหัสลับเข้ารหัส AES-GCM ด้วย `INVENTORY_ENCRYPTION_KEY`) · ไม่ส่งไปหน้าเว็บ
- **ล็อก**: บันทึกแล้วล็อกทันที · แก้ได้เมื่อ super_admin ปลดล็อก (พิมพ์ "ปลดล็อก") · trigger `provider_credentials_guard` กันแก้ตอนล็อกที่ระดับฐานข้อมูลอีกชั้น · `audit_logs` บันทึกทุกครั้งโดยตัดรหัสผ่านออก
- webhook ไม่มีลายเซ็น → ต้องมี `?key=รหัสลับ` (env `WEPAY_CALLBACK_SECRET` หรือสุ่มเก็บไว้ตอนบันทึกในหลังบ้าน) + dest_ref ต้องเป็นของเรา + **ถามผลซ้ำจาก wePAY (`get_output`) ต้องตรงกัน** จึงเชื่อ
- ตรวจ UID ตาม regex ของเกม (จาก wePAY) ก่อนตัดเงิน · หน้าเว็บให้ยืนยัน UID ก่อนจ่าย (เติมผิดคนเรียกคืนไม่ได้)
- ทุก webhook บันทึกใน `provider_callbacks` · ดูสถานะคำสั่งซื้อได้เฉพาะเจ้าของ (คนอื่น 404)

## ตั้งค่าใช้งานจริง (เจ้าของร้าน)
1. สมัครตัวแทน wePAY → เปิดใช้ API → แจ้ง **IP ของเซิร์ฟเวอร์ API** ให้ wePAY อนุญาต (ไม่งั้นได้รหัส 20005)
2. หลังบ้าน `/admin/game-topup` การ์ด "เชื่อมต่อ wePAY" (super_admin) → กรอกชื่อผู้ใช้ / รหัสผ่าน / IP (กด "ใช้ IP ตอนนี้" ได้) → บันทึก = ล็อก
   (หรือตั้ง env `WEPAY_USERNAME`, `WEPAY_PASSWORD`, `WEPAY_CALLBACK_SECRET`, `WEPAY_SERVER_IP` แทน) · ตั้ง `API_URL` = URL สาธารณะของ API (ใช้สร้าง callback)
   สำหรับ **IP ขาออกคงที่** ตั้ง `WEPAY_PROXY_URL` แบบ HTTPS ฝั่ง API ตาม [คู่มือ VPS](../../../scripts/wepay-proxy/README.md) ถ้ามี HTTP proxy เดิมให้ย้ายก่อนอัปเดต API
   การเรียก wePAY ทุกครั้ง (`wepay.client.ts`) + การตรวจ IP ในการ์ดหลังบ้าน ออกผ่าน `wepayFetch` (`wepay.http.ts`) → การ์ดโชว์ IP เดียวกับที่ wePAY เห็น (`via_proxy: true`)
   ไม่ตั้ง = ออกตรงแบบเดิม · ส่วนอื่นของเว็บไม่ผ่าน proxy · หน้าหลังบ้านเตือนเมื่อ IP ตอนนี้ไม่ตรงกับที่ลงทะเบียน
3. หลังบ้าน `/admin/game-topup` → ตรวจว่า "ตั้งค่าครบ" และเห็นยอดเงิน → นำเข้าเกม (เลือกหมวด, % กำไร)
4. `/admin/settings/game_topup` → เปิด "ขายจริง"
5. GitHub Actions เรียก `/api/cron/deliver-game` และ `/api/cron/monitor` รอบละ 5 นาทีเพื่อถามผลรายการที่ webhook ไม่มาและตรวจพร็อกซี ดูผลที่ `/admin/system`
6. เติมเงินบัญชี wePAY ให้พอเสมอ (ไม่พอ = งานค้างตรวจ) · ตั้ง "แจ้งเตือนเมื่อยอดต่ำกว่า" ที่ `/admin/settings/game_topup` (cron `wepay-balance` ทุกชั่วโมง)

## เทสต์
`src/database/local/local-supabase.spec.ts` → "game top-up via wePAY: …" (wePAY จำลอง: นำเข้า, ตรวจ UID, ตัดเงิน, กดซ้ำ, webhook รหัสผิด/ปลอม/สำเร็จ/ซ้ำ, ปฏิเสธทันที → คืนเงิน, ล้มเหลวภายหลัง → คืนเงินครั้งเดียว, เกมที่ต้องเลือกเซิร์ฟเวอร์)
และ "wePAY connection set in back office: …" (เข้ารหัส, ล็อกตอนบันทึก, ล็อกระดับฐานข้อมูล, ปลดล็อกต้อง super_admin + คำยืนยัน, audit ไม่มีรหัสผ่าน)
