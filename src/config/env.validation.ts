import { z } from 'zod';

import { AppError } from '../common/http/http';
import { logger } from '../common/logger/logger';

/**
 * ตัวแปรฝั่งเซิร์ฟเวอร์ทั้งหมด — อ่านครั้งเดียวและตรวจรูปแบบด้วย Zod
 * ไม่มีค่าใดถูกส่งไปฝั่งเบราว์เซอร์ (ไฟล์นี้ใช้เฉพาะโค้ดฝั่งเซิร์ฟเวอร์)
 */
const schema = z.object({
  SITE_URL: z.url().default('http://localhost:3000'),
  API_URL: z.url().default('http://localhost:3001'),
  SUPABASE_URL: z.url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
  OMISE_SECRET_KEY: z.string().startsWith('skey_').optional(),
  OMISE_WEBHOOK_SECRET: z.string().min(1).optional(),
  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//)
    .optional(),
  RESEND_API_KEY: z.string().startsWith('re_').optional(),
  EMAIL_FROM: z.string().default('varinzxify <no-reply@example.com>'),
  // ส่งอีเมลผ่าน SMTP (ใช้เมื่อไม่มี RESEND_API_KEY) เช่น Gmail: smtp.gmail.com · 465 · อีเมล · รหัสผ่านแอป → shared/mail/email.service.ts
  SMTP_HOST: z.string().regex(/^[a-zA-Z0-9.-]+$/).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_USER: z.string().min(3).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  // 32 ไบต์ base64 — สร้างด้วย `openssl rand -base64 32`
  INVENTORY_ENCRYPTION_KEY: z.string().min(40).optional(),
  CRON_SECRET: z.string().min(16).optional(),
  SLIP_PROVIDER: z.enum(['slipok', 'rdcw', 'none']).default('none'),
  SLIPOK_BRANCH_ID: z.string().optional(),
  SLIPOK_API_KEY: z.string().optional(),
  RDCW_CLIENT_ID: z.string().optional(),
  RDCW_CLIENT_SECRET: z.string().optional(),
  // แจ้งร้านผ่าน Telegram (ฝั่ง API เท่านั้น ห้ามส่งไปหน้าเว็บ) → shared/notify/telegram.ts
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[\w-]{20,}$/).optional(),
  // chat สำรองสำหรับแจ้ง "เว็บล่ม" ตอนฐานข้อมูลใช้ไม่ได้ (อ่าน chat id จากค่าตั้งไม่ได้) → admin/system-monitor.ts
  TELEGRAM_ALERT_CHAT_ID: z.string().optional(), // ไม่บังคับรูปแบบที่นี่ (ผิด = API ไม่ล่ม แค่ไม่ส่ง)
  // เวอร์ชันที่ deploy (Vercel ใส่ให้เอง) → แจ้ง "อัปเดตระบบ" ใน Telegram
  VERCEL_GIT_COMMIT_SHA: z.string().optional(),
  VERCEL_GIT_COMMIT_MESSAGE: z.string().optional(),
});

function read() {
  const e = process.env;
  return schema.parse({
    SITE_URL: e.NEXT_PUBLIC_SITE_URL || e.SITE_URL || undefined,
    API_URL: e.NEXT_PUBLIC_API_URL || e.API_URL || undefined,
    SUPABASE_URL: e.NEXT_PUBLIC_SUPABASE_URL || e.SUPABASE_URL || undefined,
    SUPABASE_SERVICE_ROLE_KEY: e.SUPABASE_SERVICE_ROLE_KEY || undefined,
    TURNSTILE_SECRET_KEY: e.TURNSTILE_SECRET_KEY?.trim() || undefined,
    OMISE_SECRET_KEY: e.OMISE_SECRET_KEY || undefined,
    OMISE_WEBHOOK_SECRET: e.OMISE_WEBHOOK_SECRET || undefined,
    REDIS_URL: e.REDIS_URL || undefined,
    RESEND_API_KEY: e.RESEND_API_KEY || undefined,
    EMAIL_FROM: e.EMAIL_FROM || undefined,
    SMTP_HOST: e.SMTP_HOST || undefined,
    SMTP_PORT: e.SMTP_PORT || undefined,
    SMTP_USER: e.SMTP_USER || undefined,
    SMTP_PASS: e.SMTP_PASS || undefined,
    INVENTORY_ENCRYPTION_KEY: e.INVENTORY_ENCRYPTION_KEY || undefined,
    CRON_SECRET: e.CRON_SECRET || undefined,
    SLIP_PROVIDER: e.SLIP_PROVIDER || undefined,
    SLIPOK_BRANCH_ID: e.SLIPOK_BRANCH_ID || undefined,
    SLIPOK_API_KEY: e.SLIPOK_API_KEY || undefined,
    RDCW_CLIENT_ID: e.RDCW_CLIENT_ID || undefined,
    RDCW_CLIENT_SECRET: e.RDCW_CLIENT_SECRET || undefined,
    TELEGRAM_BOT_TOKEN: e.TELEGRAM_BOT_TOKEN || undefined,
    TELEGRAM_ALERT_CHAT_ID: e.TELEGRAM_ALERT_CHAT_ID?.trim() || undefined,
    VERCEL_GIT_COMMIT_SHA: e.VERCEL_GIT_COMMIT_SHA || undefined,
    VERCEL_GIT_COMMIT_MESSAGE: e.VERCEL_GIT_COMMIT_MESSAGE || undefined,
  });
}

export type ServerEnv = z.infer<typeof schema>;
let cached: ServerEnv | undefined;

export function env(): ServerEnv {
  cached ??= read();
  return cached;
}

export function requireEnv<K extends keyof ServerEnv>(
  key: K,
): NonNullable<ServerEnv[K]> {
  const value = env()[key];
  if (value === undefined || value === null || value === '') {
    // ฟีเจอร์เสริมที่ยังไม่ได้ตั้งค่า: ตอบ 503 "ยังใช้ไม่ได้" แทนพัง 500 · ชื่อตัวแปรเก็บใน log เท่านั้น
    logger.error('env.missing', { key: String(key) });
    throw new AppError(
      503,
      'feature_unconfigured',
      'ระบบนี้ยังไม่พร้อมใช้งาน กรุณาติดต่อร้าน',
    );
  }
  return value as NonNullable<ServerEnv[K]>;
}
