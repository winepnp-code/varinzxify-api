import { z } from 'zod';

/** UID ผู้เล่น: ตัวเลขหรือตัวอักษร 4–24 ตัว (เกมส่วนใหญ่เป็นตัวเลขล้วน) */
export const playerUidSchema = z
  .string()
  .trim()
  .min(4, 'UID สั้นเกินไป')
  .max(24, 'UID ยาวเกินไป')
  .regex(/^[A-Za-z0-9_-]+$/, 'UID ใช้ได้เฉพาะตัวอักษรภาษาอังกฤษและตัวเลข');
