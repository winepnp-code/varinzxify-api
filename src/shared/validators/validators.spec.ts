import { describe, expect, it } from 'vitest';

import {
  activePlaylist,
  formatTHB,
  inMonthDayRange,
  parseAudioLink,
  parseImageLink,
  parseYoutubeId,
  playerUidSchema,
} from './';
import { newPasswordRule } from './profile';

describe('newPasswordRule', () => {
  it('ยอมรับรหัสผ่าน 8 ตัวที่มีทั้งตัวอักษรและตัวเลข', () => {
    expect(newPasswordRule.safeParse('Abc12345').success).toBe(true);
  });

  it('ปฏิเสธรหัสผ่านที่สั้นกว่า 8 ตัว', () => {
    expect(newPasswordRule.safeParse('Abc1234').success).toBe(false);
  });
});

describe('formatTHB', () => {
  it('จัดรูปแบบเงินบาทจากสตางค์', () => {
    expect(formatTHB(12900)).toContain('129');
  });

  it('ไม่รับค่าติดลบหรือไม่ใช่จำนวนเต็ม', () => {
    expect(() => formatTHB(-1)).toThrow();
    expect(() => formatTHB(10.5)).toThrow();
  });
});

describe('playerUidSchema', () => {
  it('รับ UID ตัวเลข', () => {
    expect(playerUidSchema.safeParse('123456789').success).toBe(true);
  });

  it('ปฏิเสธ UID ที่มีอักขระแปลกหรือสั้นเกินไป', () => {
    expect(playerUidSchema.safeParse('12 34;--').success).toBe(false);
    expect(playerUidSchema.safeParse('123').success).toBe(false);
  });
});

describe('parseYoutubeId (กล่องเพลง)', () => {
  const id = 'dQw4w9WgXcQ';
  it.each([
    id,
    `https://www.youtube.com/watch?v=${id}&list=PL123`,
    `youtube.com/watch?v=${id}`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube-nocookie.com/embed/${id}`,
    `https://www.youtube.com/live/${id}`,
  ])('แปลง %s ได้', (input) => {
    expect(parseYoutubeId(input)).toBe(id);
  });

  it.each([
    '',
    'hello world',
    'https://example.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/@channel',
  ])('ปฏิเสธ %s', (input) => {
    expect(parseYoutubeId(input)).toBeNull();
  });
});

describe('activePlaylist (เพลงตามเทศกาล)', () => {
  const normal = [{ video_id: 'aaaaaaaaaaa', title: 'ปกติ' }];
  const newYear = [{ video_id: 'bbbbbbbbbbb', title: 'ปีใหม่' }];
  const music = {
    playlist: normal,
    festive: [
      { from: '12-28', to: '01-03', playlist: newYear },
      { from: '04-10', to: '04-16', playlist: [] },
    ],
  };

  it('ช่วงข้ามปีใช้เพลงเทศกาล', () => {
    expect(activePlaylist(music, new Date(2026, 11, 31))).toBe(newYear);
    expect(activePlaylist(music, new Date(2027, 0, 2))).toBe(newYear);
  });

  it('นอกช่วง หรือช่วงที่ไม่มีเพลง ใช้ playlist ปกติ', () => {
    expect(activePlaylist(music, new Date(2026, 5, 1))).toBe(normal);
    expect(activePlaylist(music, new Date(2026, 3, 13))).toBe(normal);
  });

  it('inMonthDayRange ช่วงปกติ', () => {
    expect(inMonthDayRange('04-13', '04-10', '04-16')).toBe(true);
    expect(inMonthDayRange('04-17', '04-10', '04-16')).toBe(false);
  });
});

describe('parseImageLink (รูปปกแผ่นเสียง)', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUv';
  const thumb = `https://drive.google.com/thumbnail?id=${id}&sz=w256`;
  it.each([
    `https://drive.google.com/file/d/${id}/view?usp=sharing`,
    `https://drive.google.com/open?id=${id}`,
    `https://drive.google.com/uc?export=view&id=${id}`,
  ])('ลิงก์ Drive %s → ภาพย่อ', (input) => {
    expect(parseImageLink(input)).toBe(thumb);
  });

  it('ลิงก์รูป https ทั่วไปคืนค่าเดิม', () => {
    expect(parseImageLink('https://example.com/a.png')).toBe(
      'https://example.com/a.png',
    );
  });

  it.each([
    '',
    'not a url',
    'http://example.com/a.png',
    'javascript:alert(1)',
    'https://drive.google.com/drive/folders',
  ])('ปฏิเสธ %s', (input) => {
    expect(parseImageLink(input)).toBeNull();
  });
});

describe('parseAudioLink (ไฟล์เสียงหน้าร้าน)', () => {
  it('ลิงก์แชร์ Drive → ลิงก์ดาวน์โหลดตรง', () => {
    const id = '1AbCdEfGhIjKlMnOpQrStUv';
    expect(
      parseAudioLink(`https://drive.google.com/file/d/${id}/view?usp=sharing`),
    ).toBe(`https://drive.google.com/uc?export=download&id=${id}`);
  });

  it('Dropbox dl=0 → raw=1 · ลิงก์ https อื่นคืนค่าเดิม', () => {
    expect(parseAudioLink('https://www.dropbox.com/s/abc/song.mp3?dl=0')).toBe(
      'https://www.dropbox.com/s/abc/song.mp3?raw=1',
    );
    expect(parseAudioLink('https://cdn.example.com/a.ogg')).toBe(
      'https://cdn.example.com/a.ogg',
    );
  });

  it.each(['', 'song.mp3', 'http://example.com/a.mp3', 'javascript:alert(1)'])(
    '%s → null',
    (input) => {
      expect(parseAudioLink(input)).toBeNull();
    },
  );
});
