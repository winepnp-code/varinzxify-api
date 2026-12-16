# หมวดหมู่ (categories)

หมวดหมู่ซ้อนกันได้เป็นต้นไม้ ลึกไม่เกิน 3 ชั้น
ฐานข้อมูลอยู่ที่ `supabase/migrations/20270106000000_category_tree.sql`

## กติกา (ตรวจในฐานข้อมูล แก้จากทางไหนก็โดน)

| กติกา | ตรวจที่ | รหัสข้อผิดพลาด |
| --- | --- | --- |
| ย้ายหมวดเข้าไปไว้ใต้หมวดย่อยของตัวเองไม่ได้ | trigger `category_tree_guard` | `category_cycle` |
| ซ้อนกันไม่เกิน 3 ชั้น (นับทั้งกิ่งที่ย้าย) | trigger `category_tree_guard` | `category_too_deep` |
| หมวดที่มีสินค้า รับหมวดย่อยไม่ได้ | trigger `category_tree_guard` | `category_parent_has_products` |
| สินค้าอยู่ได้เฉพาะหมวดปลายทาง (หมวดที่ไม่มีหมวดย่อย) | trigger `product_leaf_category` | `category_has_children` |
| ซ่อนหมวดแม่ = ซ่อนหมวดย่อยทุกชั้นด้วย | trigger `category_hide_children` | ไม่มี |
| ลบหมวดที่มีหมวดย่อย/สินค้าไม่ได้ (หลังบ้านใช้วิธีซ่อนแทนการลบ) | foreign key | ไม่มี |
| จัดลำดับได้ทีละกลุ่ม (หมวดแม่เดียวกัน) | `reorder_categories()` | `category_mixed_groups` |

## หมวดแนะนำและส่วนลดหมวด

- `featured` = แสดงในส่วน "หมวดแนะนำ" หน้าแรก เรียงด้วย `featured_sort`
- `discount_percent` (0–90) มีผลกับสินค้าในหมวดนั้นและหมวดย่อยทุกชั้น ถ้าหมวดย่อยตั้งส่วนลดเอง ระบบจะใช้ค่าของหมวดย่อย
  - ใช้กับร้านค้าปกติเท่านั้น ไม่ใช้กับเติมเกม wePAY (`delivery_mode = provider`) และแอปพรีเมียม (`form_template_id`)
  - ถ้ามีราคาล้างสต๊อกด้วย ระบบใช้ราคาที่ถูกกว่า ไม่ลดซ้อนกัน จากนั้นจึงคิดส่วนลด VIP และคูปองตามปกติ
  - คิดราคาที่ฐานข้อมูลที่เดียว:
    - `store_unit_price()` ใช้ใน `place_order`
    - `category_price_list()` ใช้แสดงราคาหน้าร้านและในตะกร้า ผ่าน `products/clearance.ts` (`categoryPrices`, `applyClearance`)
  - แพ็กเกจที่ได้ส่วนลดหมวดจะมีค่า `category_discount` (%) ส่งไปให้หน้าเว็บ

## API (`/api/v1`)

| เส้นทาง | สิทธิ์ | ใช้ทำอะไร |
| --- | --- | --- |
| `GET /categories` | ทุกคน | หมวดที่แสดงอยู่ เป็นรายการแบน มี `parent_id`, `children_count`, `product_count` (รวมหมวดย่อย) และ `effective_discount` |
| `GET /admin/categories` | `products.manage` | ทุกหมวด รวมที่ซ่อน มี `direct_product_count` เพิ่มมาด้วย (หน้า `/admin/categories`) |
| `POST /admin/categories` | `products.manage` | เพิ่มหมวด `{ name, slug, kind, parent_id }` ระบบวางไว้ท้ายกลุ่ม |
| `POST /admin/categories/:id/move` | `products.manage` | ย้ายหมวด `{ parent_id }` ถ้าเป็น `null` จะกลายเป็นหมวดหลัก |
| `POST /admin/categories/reorder` | `products.manage` | จัดลำดับ `{ ids, featured }` ถ้า `featured = true` จะเรียงกลุ่มหมวดแนะนำ |
| `PUT /admin/categories/:id/flags` | `products.manage` | ตั้ง `{ featured?, discount_percent? }` |

- ฟอร์มเต็มของหมวด (รูป ไอคอน ชื่อในใบกำกับภาษี) ยังอยู่ที่ resource กลาง `/admin/r/categories/<id>` (`admin/resources.ts`)
- หน้าสินค้า `GET /products?category=<slug>` ของหมวดรวม จะรวมสินค้าในหมวดย่อยทุกชั้นด้วย (`categoryService.slugsWithin`)
- ทุกการแก้จะล้าง cache `catalog:v1:*`
