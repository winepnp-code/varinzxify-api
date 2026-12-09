import { isLocalSupabase } from '../../database/supabase-admin';

/**
 * โหมดทดสอบเติมเกม (ผู้ให้บริการจำลอง) — เปิดได้เฉพาะเครื่องนักพัฒนา
 * ต้องตั้ง GAME_DELIVERY_MOCK=true + ใช้ฐานข้อมูลจำลอง + ไม่ใช่ production
 * แยกไฟล์ไว้ไม่ให้ import วนกับ modules/game-topup
 */
export const mockGameDeliveryEnabled = () =>
  process.env.NODE_ENV !== 'production' &&
  process.env.GAME_DELIVERY_MOCK === 'true' &&
  isLocalSupabase();
