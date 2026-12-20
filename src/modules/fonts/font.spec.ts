import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import fontkit from '@pdf-lib/fontkit';
import { describe, expect, it } from 'vitest';

import { detectFontKind } from './font-file';
import { makePreview } from './font-subset';
import { buildLicensePdf } from './license-pdf';

/** ตรวจชนิดไฟล์ฟอนต์ + ใบรับรอง PDF (flow ทั้งระบบอยู่ใน database/local/local-supabase.spec.ts) */
describe('fonts', () => {
  it('รู้จักไฟล์ฟอนต์จากเนื้อไฟล์จริง ไม่เชื่อนามสกุล', () => {
    const head = (...bytes: number[]) => new Uint8Array([...bytes, 0, 0, 0, 0]);
    const text = (s: string) => new TextEncoder().encode(`${s}\0\0\0\0`);
    expect(detectFontKind(head(0x00, 0x01, 0x00, 0x00))).toBe('ttf');
    expect(detectFontKind(text('OTTO'))).toBe('otf');
    expect(detectFontKind(text('wOFF'))).toBe('woff');
    expect(detectFontKind(text('wOF2'))).toBe('woff2');
    expect(detectFontKind(head(0x50, 0x4b, 0x03, 0x04))).toBe('zip');
    expect(detectFontKind(text('<?php'))).toBeNull();
    expect(detectFontKind(head(0x89, 0x50, 0x4e, 0x47))).toBeNull(); // PNG
  });

  it('สร้างใบรับรองได้แม้ชื่อมีอีโมจิ/ภาษาที่ฟอนต์ PDF ไม่มี', async () => {
    const bytes = await buildLicensePdf({
      license_no: 'VZF-2027-000001',
      issued_at: '2027-01-09T03:00:00Z',
      holder_name: 'ร้านน่ารัก 🧁 可爱',
      font_name: 'Cream Cheese (ครีมชีส) ✨',
      bundle_name: null,
      tier: { name: 'Commercial Use 🧑‍💼', usage: 'ใช้ทำคอนเทนต์', conditions: 'ห้ามแจกไฟล์ ❌', devices: 1 },
      store_name: 'varinzxify',
      verify_url: `https://example.com/fonts/verify/${'a'.repeat(64)}`,
    });
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
  });

  it('ย่อไฟล์ตัวอย่างเป็น .woff2 ที่เล็กลงมาก แต่ยังมีตัวอักษรไทย/อังกฤษครบ', async () => {
    const ttf = new Uint8Array(readFileSync(join(process.cwd(), 'assets/fonts/Sarabun-Regular.ttf')));
    const { bytes, before, after } = await makePreview(ttf);
    expect(detectFontKind(bytes)).toBe('woff2');
    expect(before).toBe(ttf.byteLength);
    expect(after).toBe(bytes.byteLength);
    expect(after).toBeLessThan(before / 2);
    const font = fontkit.create(Buffer.from(bytes));
    for (const ch of 'กฮเ่้๊๋์ำ฿๙Az09@')
      expect(font.glyphForCodePoint(ch.codePointAt(0)!).id, ch).not.toBe(0);
    expect(font.glyphForCodePoint('ꙮ'.codePointAt(0)!).id).toBe(0); // ตัวที่ไม่ได้ใช้ถูกตัดออก
  });
});
