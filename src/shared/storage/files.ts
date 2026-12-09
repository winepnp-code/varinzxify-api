import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';

/** โฟลเดอร์ที่หลังบ้านอัปโหลดเอง — ลบได้อย่างปลอดภัย (ไม่แตะไฟล์ที่อ้างอิงจากที่อื่น) */
const OWNED = /^(branding|banners)\/[0-9a-f-]{36}\.(webp|avif|png|jpg)$/;

/** ลบรูปที่ไม่ได้ใช้แล้วจาก bucket product-images เพื่อไม่ให้มีไฟล์ค้างกินพื้นที่ */
export async function removeOwnedFiles(paths: unknown[]) {
  const owned = paths.filter(
    (p): p is string => typeof p === 'string' && OWNED.test(p),
  );
  if (!owned.length) return;
  const { error } = await db().storage.from('product-images').remove(owned);
  if (error)
    logger.warn('storage.cleanup_failed', { paths: owned, err: error });
}
