import { z } from 'zod';

export const lineStickerProductCode = z.string().regex(/^[1-9]\d{0,11}$/);
export const lineThemeProductCode = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const lineEmojiId = z.string().regex(/^[0-9a-f]{24}$/);
export const lineGiftProductCode = z.union([
  lineStickerProductCode, lineThemeProductCode, z.string().regex(/^emoji-[0-9a-f]{24}$/), z.string().regex(/^melody-[1-9]\d{0,11}$/),
]);

export function lineGiftShop(code: string): 'stickershop' | 'themeshop' | 'emojishop' | 'melodyshop' {
  if (code.startsWith('emoji-')) return 'emojishop';
  if (code.startsWith('melody-')) return 'melodyshop';
  return lineThemeProductCode.safeParse(code).success ? 'themeshop' : 'stickershop';
}

export function lineChecksAtDelivery(code: string) {
  const shop = lineGiftShop(code);
  return shop === 'emojishop' || shop === 'melodyshop';
}

export function linePartnerProductId(code: string) {
  return lineChecksAtDelivery(code) ? code.slice(code.indexOf('-') + 1) : code;
}
