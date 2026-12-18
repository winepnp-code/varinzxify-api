import { errors } from '../../common/http/http';
import { securityLog } from '../../common/logger/security-log';
import { db } from '../../database/supabase.service';

/**
 * ตรวจชนิดไฟล์ที่อัปโหลดจาก "เนื้อไฟล์จริง" (magic bytes) ไม่เชื่อนามสกุลหรือ Content-Type ที่เบราว์เซอร์ส่งมา (ข้อ 18)
 * ไฟล์อัปโหลดผ่าน signed URL ไปที่ Supabase Storage ก่อน แล้ว API ตรวจตอนผูกไฟล์กับข้อมูล:
 *   รูปโปรไฟล์ (users/user.service.ts) · รูปรีวิว (reviews/review.service.ts) · สลิป (payments, wallet)
 *   ไฟล์แนบแจ้งปัญหา (support — อนุญาต PDF) · รูปสินค้า/คลังรูป (admin)
 * ไม่ตรง = ลบไฟล์ทิ้ง บันทึก log แล้วตอบ 400
 * ขนาดไฟล์จำกัดที่ bucket (file_size_limit ใน migrations/20261208000100_storage.sql ฯลฯ) และเช็กซ้ำที่นี่
 */
export type UploadKind = 'png' | 'jpeg' | 'webp' | 'avif' | 'pdf';

const IMAGE_KINDS: UploadKind[] = ['png', 'jpeg', 'webp', 'avif'];
const MAX_BYTES = 5 * 1024 * 1024;

export function detectKind(head: Uint8Array): UploadKind | null {
  const b = (i: number) => head[i] ?? -1;
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...head.subarray(from, to));
  if (b(0) === 0x89 && ascii(1, 4) === 'PNG') return 'png';
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return 'jpeg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(8, 12))) return 'avif';
  if (ascii(0, 5) === '%PDF-') return 'pdf';
  return null;
}

export async function assertUploadedFile(
  bucket: string,
  path: string,
  opts: { allowPdf?: boolean; userId?: string; ip?: string } = {},
) {
  const storage = db().storage.from(bucket);
  const { data, error } = await storage.download(path);
  if (error || !data) throw errors.badRequest('ไม่พบไฟล์ที่อัปโหลด กรุณาอัปโหลดใหม่');
  const allowed = opts.allowPdf ? [...IMAGE_KINDS, 'pdf'] : IMAGE_KINDS;
  const head = new Uint8Array(await data.slice(0, 16).arrayBuffer());
  const kind = detectKind(head);
  if (data.size > 0 && data.size <= MAX_BYTES && kind && allowed.includes(kind))
    return kind;
  await storage.remove([path]).catch(() => undefined);
  securityLog('upload_rejected', {
    userId: opts.userId,
    ip: opts.ip,
    detail: `${bucket}:${kind ?? 'unknown'}:${data.size}`,
  });
  throw errors.badRequest(
    opts.allowPdf
      ? 'ไฟล์ต้องเป็นรูปภาพ (PNG, JPG, WEBP) หรือ PDF จริงเท่านั้น'
      : 'ไฟล์ต้องเป็นรูปภาพ (PNG, JPG, WEBP) จริงเท่านั้น',
  );
}
