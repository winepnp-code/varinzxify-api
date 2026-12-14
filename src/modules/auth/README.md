# auth

ระบบสมาชิกใช้ **Supabase Auth** (อีเมล/รหัสผ่าน, Google/Discord/Facebook OAuth, ยืนยันอีเมล, ลืม/รีเซ็ตรหัสผ่าน, session cookie ผ่าน Supabase SSR, MFA แบบ TOTP)

- เปิด/ปิดปุ่มผู้ให้บริการได้ที่หลังบ้าน → ตั้งค่า → สมัครสมาชิกและเข้าสู่ระบบ (`/admin/settings/auth_providers`)
- ตั้งค่า Client ID/Secret และ URL callback ของแต่ละ provider ที่ Supabase → Authentication → Sign In / Providers ก่อนเปิดปุ่มในหลังบ้าน
- สมัครด้วยอีเมลใช้ชื่อผู้ใช้ อีเมล และรหัสผ่าน ไม่ต้องกรอกชื่อที่แสดง; OAuth สร้าง session ผ่าน `/auth/callback` แล้วให้สมาชิกตั้งชื่อผู้ใช้ในบัญชี
- หน้าเว็บ: `varinzxify-client/src/app/(auth)/*` และ `varinzxify-client/src/components/features/auth/*`
- API ยืนยันตัวตนด้วย `Authorization: Bearer <access_token>` → `lib/context.ts#actorFromRequest`
- สิทธิ์ (RBAC): `roles`, `permissions`, `user_roles`, `role_permissions` + `requirePermission()` ทุก service
