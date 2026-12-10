import { describe, expect, it } from 'vitest';

import {
  activePlaylist,
  formatTHB,
  inMonthDayRange,
  parseYoutubeId,
  playerUidSchema,
} from './';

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
