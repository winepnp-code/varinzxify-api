import { z } from 'zod';

import { cached } from '../../shared/cache/cache';
import type { PublicLineSticker } from './nethinat.catalog';

export type LineStickerPreview = Omit<PublicLineSticker, 'coins'> & { coins: number | null; gift_available?: boolean };
type LineStickerDetail = LineStickerPreview & { gift_available: boolean; images: string[]; fallback_images: Record<string, string> };

const origin = 'https://store.line.me';
// จำกัดเวลารอแคตตาล็อกภายนอก เพื่อให้หน้าร้านมีโอกาสใช้ข้อมูลสำรองได้เร็วขึ้น
const catalogTimeout = 4_000;
const listings = [
  ['top', 'bestseller'], ['top_creators', 'bestseller'], ['new', 'new'], ['new_creators', 'new'],
] as const;
const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const searchPageSize = 36;
const searchResult = z.object({ totalCount: z.number().int().nonnegative(), items: z.array(z.unknown()).max(searchPageSize) });
const searchItem = z.object({
  id: z.string().regex(/^[1-9]\d{0,11}$/),
  type: z.literal('STICKER'),
  title: z.string().trim().min(1),
  authorName: z.string().nullish(),
  listIcon: z.object({ src: z.string().nullish() }).nullish(),
  newFlag: z.boolean().optional(),
  hasAnimation: z.boolean().optional(),
  hasSound: z.boolean().optional(),
});

function decodeEntities(value: string) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (!code.startsWith('#')) return entities[code] ?? entity;
    const value = code.toLowerCase().startsWith('#x') ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return value <= 0x10ffff && (value < 0xd800 || value > 0xdfff) ? String.fromCodePoint(value) : entity;
  });
}

function text(html: string) {
  return decodeEntities(html.replace(/<[^>]+>/g, '')).trim();
}

function imageUrl(value: string | undefined, code: string) {
  const url = value && URL.parse(text(value));
  return url && url.origin === 'https://stickershop.line-scdn.net' && !url.username && !url.password
    && url.pathname.startsWith(`/stickershop/v1/product/${code}/`) ? url.href : null;
}

async function request(path: string, params?: URLSearchParams, headers?: HeadersInit) {
  const url = new URL(path, origin);
  if (params) url.search = params.toString();
  const result = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(catalogTimeout), headers });
  if (result.status === 404) return null;
  if (!result.ok) throw new Error(`line_store_catalog_${result.status}`);
  return result;
}

function preview(code: string, name: string, image: string | undefined, author: string | null = null): LineStickerPreview {
  return { product_code: code, name, image_url: imageUrl(image, code), coins: null, author, groups: [] };
}

const stickerPreviewData = z.object({
  staticUrl: z.string().optional(),
  fallbackStaticUrl: z.string().optional(),
  animationUrl: z.string().optional(),
});

function previewData(tag: string) {
  const attribute = tag.match(/\sdata-preview\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const value = attribute?.[1] ?? attribute?.[2];
  if (!value) return null;
  try {
    const parsed = stickerPreviewData.safeParse(JSON.parse(decodeEntities(value)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function stickerPreviewImage(value: string | undefined, code: string) {
  const url = value && URL.parse(value);
  if (!url || url.origin !== 'https://stickershop.line-scdn.net' || url.username || url.password) return null;
  const isStickerImage = /^\/stickershop\/v1\/sticker\/[1-9]\d*\/[\w./@-]+\.png(?:;compress=true)?$/i.test(url.pathname);
  const isProductImage = url.pathname.startsWith(`/stickershop/v1/product/${code}/`) && /\.png(?:;compress=true)?$/i.test(url.pathname);
  return isStickerImage || isProductImage ? url.href : null;
}

function stickerImages(html: string, code: string) {
  const images = new Map<string, string | null>();
  for (const [tag] of html.matchAll(/<li\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    if (!tag.includes('FnStickerPreviewItem')) continue;
    const item = previewData(tag);
    if (!item) continue;
    const still = stickerPreviewImage(item.staticUrl, code) ?? stickerPreviewImage(item.fallbackStaticUrl, code);
    const animation = stickerPreviewImage(item.animationUrl, code);
    const image = animation ?? still;
    if (image) images.set(image, animation && still !== animation ? still : null);
    if (images.size === 40) break;
  }
  return { images: [...images.keys()], fallback_images: Object.fromEntries([...images].flatMap(([image, fallback]) => fallback ? [[image, fallback]] : [])) };
}

/** หน้ารวม LINE Store ใช้ภาพปกนิ่ง แม้รายการนั้นมีปก APNG ใน CDN เดียวกัน */
function animatedCover(product: LineStickerPreview) {
  if (!product.image_url || !product.groups.includes('animated')) return null;
  const url = new URL(product.image_url);
  const prefix = `/stickershop/v1/product/${product.product_code}/`;
  if (url.pathname !== `${prefix}LINEStorePC/main.png`) return null;
  url.pathname = `${prefix}iPhone/main_animation@2x.png`;
  return url.href;
}

export async function browseLineStore(page: number, groupFilter?: 'bestseller' | 'new') {
  return cached(`line-stickers:line-store:v2:page:${groupFilter ?? 'all'}:${page}`, 300, async () => {
    const sections = groupFilter ? listings.filter(([, group]) => group === groupFilter) : listings;
    const responses = await Promise.allSettled(sections.map(async ([section, group]) => {
      const response = await request(`/stickershop/showcase/${section}/th`, new URLSearchParams({ page: String(page) }));
      const html = await response?.text();
      const items: LineStickerPreview[] = [];
      if (!html) return { items, hasMore: false };
      if (!html.includes('MdCMN02List')) throw new Error('line_store_catalog_markup');
      for (const [, code, body] of html.matchAll(/<a\b[^>]*\bhref="\/stickershop\/product\/([1-9]\d{0,11})\/th(?:\?[^"<>]*)?"[^>]*>([\s\S]*?)<\/a>/g)) {
        if (!code || !body) continue;
        const title = text(body.match(/<p class="mdCMN05Ttl">([\s\S]*?)<\/p>/)?.[1] ?? '');
        if (!title) continue;
        const image = body.match(/<img\b[^>]*\bsrc="(https:\/\/stickershop\.line-scdn\.net\/[^"]+)"/)?.[1];
        const author = text(body.match(/\bdata-test="sticker-author"[^>]*>([\s\S]*?)<\//)?.[1] ?? '');
        const item = preview(code, title, image, author || null);
        item.groups.push(group);
        if (/Animation (?:only|&(?:amp;)? Sound) icon/.test(body)) item.groups.push('animated');
        if (/Sound (?:only )?icon/.test(body)) item.groups.push('sound');
        item.animation_url = animatedCover(item);
        items.push(item);
      }
      return { items, hasMore: html.includes(`href="?page=${page + 1}"`) };
    }));
    const products = new Map<string, LineStickerPreview>();
    let hasMore = false;
    for (const response of responses) {
      if (response.status === 'rejected') continue;
      hasMore ||= response.value.hasMore;
      for (const item of response.value.items) {
        const existing = products.get(item.product_code);
        if (existing) existing.groups = [...new Set([...existing.groups, ...item.groups])];
        else products.set(item.product_code, item);
      }
    }
    if (!products.size && responses.some(response => response.status === 'rejected')) throw new Error('line_store_catalog_unavailable');
    return { products: [...products.values()], hasMore };
  });
}

export async function lookupLineStore(code: string, fresh = false): Promise<LineStickerDetail | null> {
  const load = async () => {
    const response = await request(`/stickershop/product/${code}/th`);
    const html = await response?.text();
    const title = text(html?.match(/data-test="sticker-name-title"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? '');
    if (!html || !title) return null;
    const image = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/)?.[1];
    const author = html.match(/data-test="sticker-author"[^>]*>([\s\S]*?)<\/a>/)?.[1];
    const cover = imageUrl(previewData(html)?.animationUrl, code);
    const product = preview(code, title, image, author ? text(author) : null);
    if (cover) product.groups.push('animated');
    const gift_available = [...html.matchAll(/<button\b[^>]*\bdata-trigger-target\s*=\s*["']ModalWindowPresent["'][^>]*>/gi)]
      .some(([button]) => !/\sdisabled(?:\s|=|>)/i.test(button));
    return { ...product, animation_url: cover, gift_available, ...stickerImages(html, code) };
  };
  // ก่อนหักกระเป๋าอ่านต้นทางใหม่ ส่วนหน้ารวมและตัวอย่างใช้แคชลดคำขอ
  return fresh ? load() : cached(`line-stickers:line-store:v4:product:${code}`, 300, load);
}

export async function getLineStickerImages(code: string) {
  const detail = await lookupLineStore(code);
  return { images: detail?.images ?? [], fallback_images: detail?.fallback_images ?? {} };
}

export async function searchLineStore(query: string, page: number) {
  return cached(`line-stickers:line-store:v2:search:${page}:${query}`, 60, async () => {
    const offset = (page - 1) * searchPageSize;
    const params = new URLSearchParams({
      category: 'sticker', type: 'ALL', query, offset: String(offset), limit: String(searchPageSize), locale: 'th', country: 'TH',
    });
    const response = await request('/api/search/sticker', params, {
      Accept: 'application/json', 'Accept-Language': 'th-TH,th;q=0.9', 'X-Requested-With': 'XMLHttpRequest',
    });
    if (!response) throw new Error('line_store_search_unavailable');
    const result = searchResult.parse(await response.json());
    const products = result.items.flatMap(raw => {
      const item = searchItem.safeParse(raw);
      if (!item.success) return [];
      const { id, title, listIcon, authorName, newFlag, hasAnimation, hasSound } = item.data;
      const product = preview(id, title, listIcon?.src ?? undefined, authorName ?? null);
      if (newFlag) product.groups.push('new');
      if (hasAnimation) product.groups.push('animated');
      if (hasSound) product.groups.push('sound');
      product.animation_url = animatedCover(product);
      return [product];
    });
    return { products, hasMore: result.items.length > 0 && offset + result.items.length < result.totalCount };
  });
}

export const linePreviewKind = z.enum(['theme', 'emoji']);
type LinePreviewKind = z.infer<typeof linePreviewKind>;
type PreviewCard = { id: string; name: string; image_url: string | null; author: string | null;
  chart?: { kind: 'official' | 'creators'; rank: number | null } };
type PreviewDetail = PreviewCard & { description: string; images: string[] };

const previewSources = {
  theme: { shop: 'themeshop', type: 'THEME', id: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, host: 'shop.line-scdn.net' },
  emoji: { shop: 'emojishop', type: 'STICON', id: /^[0-9a-f]{24}$/, host: 'stickershop.line-scdn.net' },
} as const;
const previewSearchItem = z.object({ id: z.string(), type: z.string(), title: z.string().trim().min(1),
  authorName: z.string().nullish(), listIcon: z.object({ src: z.string().nullish() }).nullish() });

function previewAsset(kind: LinePreviewKind, id: string, source?: string | null) {
  const url = source && URL.parse(text(source));
  const prefix = kind === 'theme' ? '/themeshop/v1/products/' : '/sticonshop/v1/';
  return url && url.origin === `https://${previewSources[kind].host}` && !url.username && !url.password
    && url.pathname.startsWith(prefix) && url.pathname.split('/').includes(id) ? url.href : null;
}

async function browsePreviews(kind: LinePreviewKind, page: number, query: string): Promise<{ products: PreviewCard[]; hasMore: boolean }> {
  const source = previewSources[kind];
  if (query) {
    const offset = (page - 1) * searchPageSize;
    const params = new URLSearchParams({ category: kind, type: 'ALL', query, offset: String(offset),
      limit: String(searchPageSize), locale: 'th', country: 'TH' });
    const response = await request(`/api/search/${kind}`, params, {
      Accept: 'application/json', 'Accept-Language': 'th-TH,th;q=0.9', 'X-Requested-With': 'XMLHttpRequest',
    });
    if (!response) throw new Error('line_store_preview_search_unavailable');
    const result = searchResult.parse(await response.json());
    const products = result.items.flatMap(raw => {
      const item = previewSearchItem.safeParse(raw);
      if (!item.success || item.data.type !== source.type || !source.id.test(item.data.id)) return [];
      const { id, title, listIcon, authorName } = item.data;
      return [{ id, name: title, image_url: previewAsset(kind, id, listIcon?.src), author: authorName ?? null }];
    });
    return { products, hasMore: result.items.length > 0 && offset + result.items.length < result.totalCount };
  }
  const sections = await Promise.all((['top', 'top_creators'] as const).map(async section => {
    const response = await request(`/${source.shop}/showcase/${section}/th`, new URLSearchParams({ page: String(page) }));
    return { html: (await response?.text()) ?? '', section };
  }));
  const products = new Map<string, PreviewCard>();
  for (const { html, section } of sections) {
    const seen = new Set<string>();
    for (const [, shop, id, body] of html.matchAll(/<a\b[^>]*\bhref="\/(themeshop|emojishop)\/product\/([^/"?]+)\/th(?:\?[^"<>]*)?"[^>]*>([\s\S]*?)<\/a>/g)) {
      if (shop !== source.shop || !id || !source.id.test(id) || !body || seen.has(id)) continue;
      const image = [...body.matchAll(/<img\b[^>]*\bsrc="(https:\/\/[^"]+)"/g)]
        .map(([, url]) => previewAsset(kind, id, url)).find(Boolean) ?? null;
      const name = text(body.match(/<p class="mdCMN05Ttl"[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? body.match(/<img\b[^>]*\balt="([^"]+)"/)?.[1] ?? '');
      if (!name) continue;
      seen.add(id);
      if (products.has(id)) continue;
      const chart = kind === 'theme' ? { kind: section === 'top' ? 'official' as const : 'creators' as const, rank: page === 1 ? seen.size : null } : undefined;
      products.set(id, { id, name, image_url: image, author: null, chart });
    }
  }
  if (!products.size && sections.some(({ html }) => html && !html.includes('MdCMN02List'))) throw new Error('line_store_preview_markup');
  return { products: [...products.values()], hasMore: sections.some(({ html }) => html.includes(`href="?page=${page + 1}"`)) };
}

async function previewDetails(kind: LinePreviewKind, id: string): Promise<PreviewDetail | null> {
  const source = previewSources[kind];
  if (!source.id.test(id)) return null;
  return cached(`line-preview:v1:detail:${kind}:${id}`, 300, async () => {
    const response = await request(`/${source.shop}/product/${id}/th`);
    const html = await response?.text();
    if (!html) return null;
    const meta = (field: 'title' | 'description' | 'image') =>
      html.match(new RegExp(`<meta\\s+property="og:${field}"\\s+content="([^"]+)"`))?.[1] ?? '';
    const name = text(meta('title')).replace(/\s+–\s+.*?\|\s*LINE STORE$/, '').trim();
    if (!name) return null;
    const decoded = html.replaceAll('&quot;', '"');
    const imagePattern = kind === 'theme'
      ? /https:\/\/shop\.line-scdn\.net\/themeshop\/v1\/products\/[^"'\s<>]+\/ANDROID\/th\/preview_\d+_\d+x\d+\.png/g
      : /https:\/\/stickershop\.line-scdn\.net\/sticonshop\/v1\/sticon\/[^"'\s<>);]+/g;
    const images = [...new Set((decoded.match(imagePattern) ?? []).flatMap(raw => {
      const url = previewAsset(kind, id, raw);
      return url ? [url] : [];
    }))].slice(0, kind === 'theme' ? 4 : 40);
    return { id, name, image_url: previewAsset(kind, id, meta('image')), author: null, description: text(meta('description')), images };
  });
}

export async function getLinePreviews(kind: LinePreviewKind, page: number, query: string, item?: string) {
  const [catalog, selected] = await Promise.all([
    cached(`line-preview:v2:${kind}:${page}:${query}`, query ? 60 : 300, () => browsePreviews(kind, page, query)).catch(() => null),
    item ? previewDetails(kind, item).catch(() => null) : null,
  ]);
  return { page, has_more: page < 9999 && (catalog?.hasMore ?? false), catalog_available: catalog !== null,
    products: catalog?.products ?? [], selected };
}
