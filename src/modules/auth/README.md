# auth

ระบบสมาชิกใช้ **Supabase Auth** (อีเมล/รหัสผ่าน, Google OAuth, ยืนยันอีเมล, ลืม/รีเซ็ตรหัสผ่าน, session แบบ httpOnly cookie, MFA แบบ TOTP)

- หน้าเว็บ: `frontend/web/src/app/(auth)/*` และ `frontend/web/src/components/auth/*`
- API ยืนยันตัวตนด้วย `Authorization: Bearer <access_token>` → `lib/context.ts#actorFromRequest`
- สิทธิ์ (RBAC): `roles`, `permissions`, `user_roles`, `role_permissions` + `requirePermission()` ทุก service
- งานต่อ: บังคับ MFA (AAL2) สำหรับบทบาท staff ขึ้นไปใน `frontend/web/src/proxy.ts`
