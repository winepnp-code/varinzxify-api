import { describe, expect, it } from 'vitest';

import { detectKind } from './upload-check';

// ตรวจชนิดไฟล์จากเนื้อไฟล์จริง (upload-check.ts) — ไม่เชื่อนามสกุล/Content-Type
const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(
    parts.flatMap((p) => (typeof p === 'string' ? [...Buffer.from(p)] : p)),
  );

describe('detectKind', () => {
  it('รู้จักรูปจริงและ PDF', () => {
    expect(detectKind(bytes([0x89], 'PNG\r\n'))).toBe('png');
    expect(detectKind(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(detectKind(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '))).toBe('webp');
    expect(detectKind(bytes([0, 0, 0, 0x1c], 'ftypavif'))).toBe('avif');
    expect(detectKind(bytes('%PDF-1.7'))).toBe('pdf');
  });

  it('HTML/สคริปต์/SVG ที่ปลอมเป็นรูป = ไม่รู้จัก', () => {
    expect(detectKind(bytes('<html><script>alert(1)</script>'))).toBeNull();
    expect(detectKind(bytes('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
    expect(detectKind(bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt '))).toBeNull();
    expect(detectKind(new Uint8Array())).toBeNull();
  });
});
