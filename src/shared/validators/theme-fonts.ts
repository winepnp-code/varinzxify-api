// รหัสฟอนต์ที่ API รับใน theme และหลังบ้านใช้สร้างรายการให้เลือก
export const THEME_FONTS = [
  'kanit',
  'prompt',
  'anuphan',
  'noto-sans-thai',
  'sarabun',
  'ibm-plex-sans-thai',
  'bai-jamjuree',
] as const;

export type ThemeFont = (typeof THEME_FONTS)[number];

export const DEFAULT_HEADING_FONT: ThemeFont = 'kanit';
export const DEFAULT_BODY_FONT: ThemeFont = 'prompt';
