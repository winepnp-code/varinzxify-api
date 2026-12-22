# varinzxify-api — ระบบหลังบ้านร้าน varinzxify

หลังบ้านของร้านขายสินค้าดิจิทัล varinzxify: **API + ฐานข้อมูล + business logic + ความลับทั้งหมด**
Next.js 16 (route handlers) · TypeScript 7 · Supabase (Postgres) · Redis · Omise · Resend · Zod

หน้าเว็บอยู่ที่ **[varinzxify-web](https://github.com/winepnp-code/varinzxify-web)** เรียกเข้ามาทาง HTTP `/api/v1`

```
src/app.module.ts           รวม controller ทุกโมดูลเป็นตาราง /api/v1
src/modules/<ชื่อ>/          controller, service, repository, dtos/, types/, *.spec.ts
src/common/                 router, guards (สิทธิ์, rate limit), http, logger
src/database/               Supabase client + ชนิดข้อมูล + ฐานข้อมูลจำลองในเครื่อง (PGlite)
src/shared/                 security, cache (Redis), mail, payments (Omise/สลิป), validators
src/app/api/                route: v1, webhook Omise, cron
supabase/                   migrations, seed, SQL tests
scripts/export-types.mjs    ส่งชนิดข้อมูล (.d.ts) ให้หน้าเว็บ → ../varinzxify-client/api-types
```

## เริ่มใช้งาน

ต้องมี Node.js 26

```bash
npm install -g npm@12.2.3
npm install
cp .env.example .env.local     # ยังไม่มี Supabase = ใช้ฐานข้อมูลจำลองในเครื่องอัตโนมัติ
npm run dev                    # http://localhost:3001
```

แนะนำให้โคลนคู่กับหน้าเว็บไว้ในโฟลเดอร์เดียวกัน (`varinzxify/varinzxify-client` + `varinzxify/varinzxify-api`)
เทสต์ที่เทียบ 2 ฝั่ง (`app.contract.spec.ts`, `validators-sync.spec.ts`) จะรันเมื่อมีโฟลเดอร์หน้าเว็บข้างๆ และข้ามเองถ้าไม่มี

## คำสั่ง

| คำสั่ง | ทำอะไร |
| --- | --- |
| `npm run dev` | รัน API |
| `npm run typecheck` | ตรวจ TypeScript + ส่งชนิดข้อมูลให้หน้าเว็บ (ถ้ามีโฟลเดอร์ข้างๆ) |
| `npm test` | unit test + ทดสอบกับฐานข้อมูลจำลอง (Vitest) |
| `npm run build` | build production |
| `npm run types:export` | สร้าง `../varinzxify-client/api-types` ใหม่ |
| `npm run db:start` / `db:reset` | Supabase ในเครื่อง (ต้องมี Docker) |

## Deploy (Vercel)

สร้างโปรเจกต์จาก repo นี้ ใส่ env ตาม `.env.example`

สำหรับ wePAY ดู [ติดตั้ง VPS และตรวจ IP คงที่](scripts/wepay-proxy/README.md) หากใช้ HTTP proxy เดิม ต้องย้ายไป HTTPS ก่อนอัปเดต API รุ่นนี้ ทดสอบ HTTPS ในเครื่องด้วย OpenSSL (Windows ใช้ตัวที่มากับ Git for Windows)

cron: `vercel.json` มีเฉพาะงานวันละครั้ง (ใช้ได้กับ Vercel แผนฟรี) · งานที่ถี่กว่านั้นรันจาก GitHub Actions
(`.github/workflows/cron.yml` ทุก 5 นาที) ต้องตั้งใน GitHub → Settings → Secrets and variables → Actions:
Variable `API_URL` (URL ของ API บน Vercel) และ Secret `CRON_SECRET` (ค่าเดียวกับใน Vercel)
migration ใหม่ขึ้นฐานข้อมูลจริงผ่าน workflow `Database migrate` (ต้องตั้ง secrets และ Environment `production`)
