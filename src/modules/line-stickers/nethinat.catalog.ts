import { z } from 'zod';

import { errors } from '../../common/http/http';
import { cached } from '../../shared/cache/cache';
import { lineEmojiId, lineGiftShop, linePartnerProductId, lineThemeProductCode } from './line-product';

const PRODUCT_CODE = /^[1-9]\d{0,11}$/;
const STORE_LINK = /^https:\/\/store\.line\.me\/stickershop\/product\/([1-9]\d{0,11})(?:\/[a-z-]{2,8})?\/?(?:[?#][^\s]*)?$/i;
// จำกัดเวลารอแคตตาล็อกภายนอก เพื่อไม่ให้หน้าแรกค้างเมื่อ Partner API ช้า
const catalogTimeout = 4_000;
const sticker = z.object({
  shopId: z.literal('stickershop'),
  productId: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(PRODUCT_CODE)),
  title: z.string().trim().min(1).max(120),
  author: z.string().trim().max(120).nullish(),
  thumbnailUrl: z.string().max(500).nullish(),
  animationUrl: z.string().max(500).nullish(),
  coinPrice: z.number().int().positive().max(999999),
  hasAnimation: z.boolean().optional(),
  hasSound: z.boolean().optional(),
  isRegionLocked: z.boolean().optional(),
});
const response = z.object({
  ok: z.literal(true), items: z.array(z.unknown()).max(500),
  sections: z.object({
    bestseller: z.array(z.unknown()).max(100).optional(),
    new: z.array(z.unknown()).max(100).optional(),
    animated: z.array(z.unknown()).max(100).optional(),
    theme: z.array(z.unknown()).max(100).optional(),
    emoji: z.array(z.unknown()).max(100).optional(),
    melody: z.array(z.unknown()).max(100).optional(),
  }).nullish(),
  isDirectProduct: z.boolean().optional(),
  isRegionLocked: z.boolean().optional(),
});

export function lineStickerCode(value: string) {
  return PRODUCT_CODE.test(value) ? value : STORE_LINK.exec(value)?.[1];
}

function thumbnail(value?: string | null) {
  const url = value && URL.parse(value);
  return url && url.origin === 'https://stickershop.line-scdn.net' && !url.username && !url.password
    ? url.href : null;
}

async function load(query: string, shop: ReturnType<typeof lineGiftShop> = 'stickershop') {
  // อ่านแคตตาล็อกสาธารณะเท่านั้น ใช้สัญญา Partner แยกสำหรับการสั่งซื้อ
  const url = new URL(query ? '/catalog/search' : '/catalog/home', 'https://api.nethinatservice.com');
  if (query) {
    url.searchParams.set('shop', shop);
    url.searchParams.set('q', query);
  }
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(catalogTimeout), redirect: 'error' });
  if (!res.ok) throw new Error(`nethinat_catalog_${res.status}`);
  return response.parse(await res.json());
}

type Group = 'bestseller' | 'new' | 'animated' | 'sound';
export type PublicLineSticker = {
  product_code: string; name: string; coins: number; image_url: string | null; author: string | null; groups: Group[];
  animation_url?: string | null;
};

function normalize(data: Awaited<ReturnType<typeof load>>) {
  const products = new Map<string, PublicLineSticker>();
  const add = (raw: unknown, group?: Group) => {
    const item = sticker.safeParse(raw);
    if (!item.success || item.data.isRegionLocked) return;
    const s = item.data;
    const previous = products.get(s.productId);
    const groups = new Set<Group>(previous?.groups);
    if (group) groups.add(group);
    if (s.hasAnimation) groups.add('animated');
    if (s.hasSound) groups.add('sound');
    products.set(s.productId, {
      product_code: s.productId, name: s.title, coins: s.coinPrice,
      image_url: thumbnail(s.thumbnailUrl), animation_url: thumbnail(s.animationUrl) ?? previous?.animation_url,
      author: s.author || null, groups: [...groups],
    });
  };
  if (!data.isRegionLocked) {
    data.items.forEach(item => add(item));
    for (const group of ['bestseller', 'new', 'animated'] as const) {
      data.sections?.[group]?.forEach(item => add(item, group));
    }
  }
  return [...products.values()];
}

export async function browseNethinatStickers(query: string) {
  return cached(`line-stickers:public:v2:${query}`, query ? 60 : 300, async () => {
    const data = await load(query);
    return normalize(data);
  });
}

const extraGift = z.object({
  shopId: z.enum(['emojishop', 'melodyshop']),
  productId: z.union([z.string(), z.number()]).transform(String),
  title: z.string().trim().min(1).max(180),
  author: z.string().trim().max(160).nullish(),
  thumbnailUrl: z.string().max(500).nullish(),
  soundUrl: z.string().max(500).nullish(),
  coinPrice: z.number().int().positive().max(999999).nullish(),
  isRegionLocked: z.boolean().optional(),
});

export type ExtraLineKind = 'emoji' | 'melody';
const extraShops = { emoji: 'emojishop', melody: 'melodyshop' } as const;
const extraQueries = { emoji: ['แมว', 'LINE', 'น่ารัก'], melody: ['TOP', 'DICE', 'รัก', 'เพลง'] } as const;

export function extraLineId(kind: ExtraLineKind, value: string) {
  const isValid = (id: string) => kind === 'emoji' ? lineEmojiId.safeParse(id).success : PRODUCT_CODE.test(id);
  if (isValid(value)) return value;
  const url = URL.parse(value);
  if (!url || url.username || url.password) return undefined;
  const match = kind === 'emoji' && url.origin === 'https://store.line.me'
    ? /^\/emojishop\/product\/([^/]+)(?:\/[a-z-]{2,8})?\/?$/i.exec(url.pathname)
    : kind === 'melody' && url.origin === 'https://melody.line.me' ? /^\/songs\/([^/]+)\/?$/.exec(url.pathname) : null;
  const id = match?.[1];
  return id && isValid(id) ? id : undefined;
}

function melodyAsset(value: string | null | undefined, pathname: RegExp) {
  const url = value && URL.parse(value);
  return url && url.origin === 'https://melody-assets.line-scdn.net' && !url.username && !url.password
    && pathname.test(url.pathname) ? url.href : null;
}

function normalizeExtraGift(kind: ExtraLineKind, raw: unknown) {
  const item = extraGift.safeParse(raw);
  if (!item.success || item.data.shopId !== extraShops[kind] || item.data.isRegionLocked) return null;
  const { productId: id, title, author, thumbnailUrl, soundUrl, coinPrice } = item.data;
  if (!(kind === 'emoji' ? lineEmojiId.safeParse(id).success : PRODUCT_CODE.test(id))) return null;
  const icon = kind === 'emoji' ? thumbnail(thumbnailUrl) : null;
  return { id, name: title, author: author || null, coins: coinPrice ?? null,
    image_url: kind === 'emoji'
      ? (icon && new URL(icon).pathname.startsWith('/sticonshop/v1/') ? icon : null)
      : melodyAsset(thumbnailUrl, /^\/musics\/public\/[\w/-]+\.(?:jpg|jpeg|png|webp)$/i),
    preview_url: kind === 'melody' ? melodyAsset(soundUrl, /^\/music_files\/public\/[\w/-]+-prv\.(?:m4a|mp3)$/i) : null };
}

function extraDirectQuery(kind: ExtraLineKind, id: string) {
  return kind === 'emoji' ? `https://store.line.me/emojishop/product/${id}/th` : id;
}

export async function browseNethinatExtra(kind: ExtraLineKind, query: string) {
  const direct = extraLineId(kind, query);
  return cached(`line-stickers:extra:v1:${kind}:${query}`, query ? 60 : 300, async () => {
    const shop = extraShops[kind];
    const searches = query ? [direct ? extraDirectQuery(kind, direct) : query] : ['', ...extraQueries[kind]];
    const feeds = await Promise.allSettled(searches.map(search => load(search, shop)));
    const products = new Map<string, NonNullable<ReturnType<typeof normalizeExtraGift>>>();
    if (feeds.every(feed => feed.status === 'rejected')) throw new Error('nethinat_catalog_unavailable');
    for (const feed of feeds) {
      if (feed.status !== 'fulfilled' || feed.value.isRegionLocked) continue;
      const { items, sections } = feed.value;
      for (const raw of [...items, ...(sections?.bestseller ?? []), ...(sections?.[kind] ?? [])]) {
        const item = normalizeExtraGift(kind, raw);
        if (!item || (direct && item.id !== direct)) continue;
        const previous = products.get(item.id);
        products.set(item.id, { ...item, coins: item.coins ?? previous?.coins ?? null,
          image_url: item.image_url ?? previous?.image_url ?? null, preview_url: item.preview_url ?? previous?.preview_url ?? null });
      }
    }
    return [...products.values()];
  });
}

export async function lookupNethinatExtra(code: string) {
  const kind = lineGiftShop(code) === 'emojishop' ? 'emoji' : 'melody';
  const id = linePartnerProductId(code);
  const data = await load(extraDirectQuery(kind, id), extraShops[kind]);
  if (data.isRegionLocked) throw errors.unprocessable('line_sticker_region_locked', 'สินค้า LINE รายการนี้จำกัดภูมิภาค');
  const product = data.items.map(raw => normalizeExtraGift(kind, raw)).find(item => item?.id === id);
  if (!data.isDirectProduct || !product) throw errors.notFound('สินค้าในแคตตาล็อก Nethinat');
  if (product.coins === null) throw errors.conflict('line_sticker_unavailable', 'Nethinat ยังไม่ยืนยันจำนวนเหรียญของสินค้านี้');
  return { ...product, name: product.name.slice(0, 120), coins: product.coins };
}

export async function lookupNethinatSticker(code: string) {
  const data = await load(code);
  if (data.isRegionLocked) throw errors.unprocessable('line_sticker_region_locked', 'สติกเกอร์ชุดนี้จำกัดภูมิภาค');
  const product = normalize(data).find(item => item.product_code === code);
  if (!data.isDirectProduct || !product) throw errors.notFound('สติกเกอร์ในแคตตาล็อก Nethinat');
  return product;
}

const theme = z.object({
  shopId: z.literal('themeshop'), productId: lineThemeProductCode,
  title: z.string().trim().min(1).max(120), coinPrice: z.number().int().positive().max(999999),
  thumbnailUrl: z.string().max(500).nullish(), isRegionLocked: z.boolean().optional(),
});

export async function browseNethinatThemes(query = '') {
  const entries = await cached<[string, number][]>(`line-stickers:theme-coins:${query}`, query ? 60 : 300, async () => {
    const data = await load(query, 'themeshop');
    const coins = new Map<string, number>();
    if (data.isRegionLocked) return [];
    for (const raw of [...data.items, ...(data.sections?.theme ?? [])]) {
      const item = theme.safeParse(raw);
      if (item.success && !item.data.isRegionLocked) coins.set(item.data.productId, item.data.coinPrice);
    }
    return [...coins];
  });
  return new Map(entries);
}

export async function lookupNethinatTheme(code: string) {
  // Nethinat ตรวจสินค้าธีมจากลิงก์เต็ม ส่วนการค้นด้วย UUID ตรงๆ ให้ผลเป็นรายการว่าง
  const data = await load(`https://store.line.me/themeshop/product/${code}/th`, 'themeshop');
  const match = data.items.map((item) => theme.safeParse(item)).find((item) => item.success && item.data.productId === code);
  if (data.isRegionLocked || (match?.success && match.data.isRegionLocked)) {
    throw errors.unprocessable('line_sticker_region_locked', 'ธีมนี้จำกัดภูมิภาค');
  }
  if (!data.isDirectProduct || !match?.success) throw errors.notFound('ธีมในแคตตาล็อก Nethinat');
  const cover = match.data.thumbnailUrl && URL.parse(match.data.thumbnailUrl);
  return { name: match.data.title, coins: match.data.coinPrice,
    image_url: cover && cover.origin === 'https://shop.line-scdn.net' && !cover.username && !cover.password
      && cover.pathname.startsWith('/themeshop/v1/products/') && cover.pathname.split('/').includes(code) ? cover.href : null };
}
