# ศูนย์คู่มือ (help)

คู่มือมี 2 แหล่ง หน้าเว็บรวมให้เป็นรายการเดียว

| แหล่ง                  | อยู่ที่                                     | ใครแก้                                                |
| --------------------- | --------------------------------------- | ---------------------------------------------------- |
| คู่มือหลัก (ทุกระบบของเว็บ) | `varinzxify-client/src/content/guides/` | นักพัฒนา (แก้พร้อมฟีเจอร์)                                 |
| บทความของร้าน          | ตาราง `help_articles` (module นี้)        | แอดมินที่มีสิทธิ์ `content.manage` ที่ `/admin/help/articles` |

เนื้อหาเป็น "block" ข้อความล้วน ไม่รับ HTML (`dtos/help.dto.ts`):
`text` ย่อหน้า · `step` ขั้นตอน (`href` หน้าที่ต้องไป, `target` ชื่อ `data-guide` ของปุ่มที่จะไฮไลต์) · `tip` / `warning` / `info` กล่องสี · `faq` คำถาม-คำตอบ
ลิงก์รับเฉพาะ `/path` ในเว็บ หรือ `https://`

## API (`/api/v1`)

| เส้นทาง                                 | สิทธิ์                         | ใช้ทำอะไร                               |
| -------------------------------------- | --------------------------- | -------------------------------------- |
| `GET /help/articles?audience=customer` | ทุกคน                        | บทความลูกค้าที่เผยแพร่ (หน้า `/help`)        |
| `GET /help/articles?audience=admin`    | ทีมงาน (มีสิทธิ์ ≥ 1 และผ่าน 2FA) | บทความแอดมินที่เผยแพร่ (หน้า `/admin/help`) |
| `GET /admin/help/articles`             | `content.manage`            | ทุกบทความรวมฉบับร่าง                      |
| `GET /admin/help/articles/:id`         | `content.manage`            | บทความเดียว (ไม่พบ = 404)                |
| `POST /admin/help/articles`            | `content.manage`            | สร้าง (slug ซ้ำ = 409 `slug_taken`)      |
| `PUT /admin/help/articles/:id`         | `content.manage`            | แก้ทั้งบทความ                             |
| `DELETE /admin/help/articles/:id`      | `content.manage`            | ลบ                                     |

หัวข้อ (`topic`) ต้องตรงกับกลุ่มผู้อ่าน (`HELP_TOPICS`) · ทุกการแก้บันทึกใน audit log (trigger `audit_row`)
