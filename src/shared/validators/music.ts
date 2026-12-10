/**
 * กล่องเพลงประจำร้าน: แปลงลิงก์ YouTube → รหัสวิดีโอ และเลือกเพลงตามเทศกาล
 * ใช้ที่: หลังบ้าน music-editor.tsx (วางลิงก์) · หน้าเว็บ components/music/ (เลือกเพลงวันนี้ + รูปปก)
 * API ตรวจรหัสซ้ำอีกชั้นใน settingSchemas.music (modules/settings/dtos/settings.dto.ts)
 */

/** รหัสวิดีโอ YouTube 11 ตัว */
export const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * แปลงลิงก์ YouTube ทุกแบบ (youtu.be, watch?v=, shorts, embed, live, music.youtube.com) หรือรหัสเปล่า → รหัส 11 ตัว
 * ไม่ใช่ลิงก์วิดีโอ YouTube → null
 */
export function parseYoutubeId(input: string): string | null {
  const text = input.trim();
  if (YOUTUBE_ID.test(text)) return text;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const [, kind, value] = url.pathname.split('/');
  let id: string | null | undefined = null;
  if (host === 'youtu.be') id = kind;
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (kind === 'watch') id = url.searchParams.get('v');
    else if (['shorts', 'embed', 'live', 'v'].includes(kind ?? '')) id = value;
  }
  return id && YOUTUBE_ID.test(id) ? id : null;
}

/**
 * ลิงก์รูปปกแผ่นเสียง → URL รูปที่แสดงได้
 * ลิงก์แชร์ Google Drive (/file/d/ID/…, open?id=ID, uc?id=ID) → ภาพย่อของ Drive · ลิงก์ https อื่นคืนค่าเดิม · ผิดรูป → null
 */
export function parseImageLink(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.hostname === 'drive.google.com') {
    const id =
      url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/)?.[1] ??
      url.searchParams.get('id');
    if (!id || !/^[A-Za-z0-9_-]{10,}$/.test(id)) return null;
    return `https://drive.google.com/thumbnail?id=${id}&sz=w256`;
  }
  return url.href;
}

/**
 * ลิงก์ไฟล์เสียงของร้าน (แหล่ง file) → URL ที่ <audio> เล่นได้
 * ลิงก์แชร์ Google Drive → ลิงก์ดาวน์โหลดตรง · Dropbox (dl=0) → raw=1 · ลิงก์ https อื่นคืนค่าเดิม · ผิดรูป/ไม่ใช่ https → null
 * ใช้ที่: หลังบ้าน music-editor.tsx (ตรวจตอนวางลิงก์) · หน้าร้าน components/music/instrument-dock.tsx (ก่อนเล่น)
 */
export function parseAudioLink(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.hostname === 'drive.google.com') {
    const id =
      url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/)?.[1] ??
      url.searchParams.get('id');
    if (!id || !/^[A-Za-z0-9_-]{10,}$/.test(id)) return null;
    return `https://drive.google.com/uc?export=download&id=${id}`;
  }
  if (url.hostname === 'www.dropbox.com' || url.hostname === 'dropbox.com') {
    url.searchParams.delete('dl');
    url.searchParams.set('raw', '1');
  }
  return url.href;
}

/** เพลงหนึ่งเพลง (ตรงกับ MusicTrack ใน settings.type.ts) */
export interface MusicTrackLike {
  video_id: string;
  title: string;
}

/** วันนี้ (MM-DD) อยู่ในช่วง from–to ไหม · ช่วงข้ามปี เช่น 12-28 → 01-03 ก็ได้ */
export function inMonthDayRange(
  today: string,
  from: string,
  to: string,
): boolean {
  return from <= to
    ? today >= from && today <= to
    : today >= from || today <= to;
}

/** เพลงที่ควรเล่นวันนี้: ช่วงเทศกาลแรกที่ตรงวันและมีเพลง → ใช้ชุดนั้น ไม่งั้นใช้ playlist ปกติ */
export function activePlaylist<T extends MusicTrackLike>(
  music: {
    playlist: T[];
    festive?: { from: string; to: string; playlist: T[] }[];
  },
  date: Date,
): T[] {
  const pad = (n: number) => String(n).padStart(2, '0');
  const today = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const festive = (music.festive ?? []).find(
    (f) => f.playlist.length > 0 && inMonthDayRange(today, f.from, f.to),
  );
  return festive?.playlist ?? music.playlist;
}
