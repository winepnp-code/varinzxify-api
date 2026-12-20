import subsetFont from 'subset-font';

/**
 * ย่อไฟล์ตัวอย่างฟอนต์ (สำหรับทดลองพิมพ์ในหน้าร้าน) ← font.admin.ts attach()
 *   - เก็บเฉพาะตัวอักษรที่หน้าเว็บใช้: ไทยทั้งหมด (ก–ฮ สระ วรรณยุกต์ เลขไทย ฯ ๆ ฿) + อังกฤษ/ตัวเลข/เครื่องหมาย
 *   - แปลงเป็น .woff2 (บีบอัดดีที่สุด เบราว์เซอร์ทุกตัวเปิดได้) → หน้าร้านโหลดเร็วขึ้น
 *   - ใช้ HarfBuzz (ตัวเดียวกับเบราว์เซอร์) → สระ/วรรณยุกต์ไทยยังวางตำแหน่งถูก
 * ไฟล์ขายจริงไม่ผ่านตรงนี้ (ลูกค้าต้องได้ไฟล์เต็ม)
 */

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i)).join('');

/** ตัวอักษรที่เก็บไว้ในไฟล์ตัวอย่าง (ตรงกับตารางตัวอักษร GLYPH_SETS ของหน้าเว็บ varinzxify-client/src/lib/fonts.ts) */
export const PREVIEW_CHARS =
  range(0x20, 0x7e) + // อังกฤษ ตัวเลข เครื่องหมาย
  range(0x0e01, 0x0e3a) + // ก–ฮ ฤ ฦ สระ ะ ั า ำ ิ ี ึ ื ุ ู ฺ
  range(0x0e3f, 0x0e5b) + // ฿ เ แ โ ใ ไ ๅ ๆ ็ ่ ้ ๊ ๋ ์ ํ ๎ ๏ เลขไทย ๚ ๛
  '“”‘’…–—•·°×÷€£¥©®™';

/** ผลการย่อ: ไฟล์ใหม่ (.woff2) + ขนาดก่อน/หลัง ให้หน้าแอดมินบอกเจ้าของร้าน */
export interface PreviewResult {
  bytes: Uint8Array;
  before: number;
  after: number;
}

export async function makePreview(font: Uint8Array): Promise<PreviewResult> {
  const out = await subsetFont(Buffer.from(font), PREVIEW_CHARS, { targetFormat: 'woff2' });
  return { bytes: new Uint8Array(out), before: font.byteLength, after: out.byteLength };
}
