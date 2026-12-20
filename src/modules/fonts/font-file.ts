/**
 * ตรวจชนิดไฟล์ฟอนต์จาก "เนื้อไฟล์จริง" (magic bytes) ไม่เชื่อนามสกุลที่หน้าเว็บส่งมา
 * ← font.admin.ts attach() ตอนแอดมินอัปไฟล์ตัวอย่าง/ไฟล์ขาย (แบบเดียวกับ shared/security/upload-check.ts ของรูปภาพ)
 */
export type FontFileKind = 'ttf' | 'otf' | 'woff' | 'woff2' | 'zip';

export function detectFontKind(head: Uint8Array): FontFileKind | null {
  const b = (i: number) => head[i] ?? -1;
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (b(0) === 0x00 && b(1) === 0x01 && b(2) === 0x00 && b(3) === 0x00) return 'ttf';
  if (ascii(0, 4) === 'true') return 'ttf'; // TrueType แบบ Mac เก่า
  if (ascii(0, 4) === 'OTTO') return 'otf';
  if (ascii(0, 4) === 'wOFF') return 'woff';
  if (ascii(0, 4) === 'wOF2') return 'woff2';
  if (b(0) === 0x50 && b(1) === 0x4b && b(2) === 0x03 && b(3) === 0x04) return 'zip';
  return null;
}

/** ไฟล์ตัวอย่าง (สาธารณะ) = ฟอนต์เท่านั้น · ไฟล์ขาย = ฟอนต์หรือ zip (หลายน้ำหนักในชุดเดียว) */
export const PREVIEW_KINDS: FontFileKind[] = ['ttf', 'otf', 'woff', 'woff2'];
export const FILE_KINDS: FontFileKind[] = ['ttf', 'otf', 'woff', 'woff2', 'zip'];

/** Content-Type ตอนอัปโหลด (ต้องอยู่ใน allowed_mime_types ของ bucket: migrations/20270109000000_font_store.sql) */
export const FONT_MIME: Record<FontFileKind, string> = {
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  zip: 'application/zip',
};
