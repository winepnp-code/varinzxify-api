import { after } from 'next/server';
import { z } from 'zod';

import { type Actor, requireActor, requirePermission } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { normalizeLineFriendLink } from '../../shared/validators/line-recipient';
import { channelService } from '../channels/channel.service';
import { assertFeature, assertOrdersOpen } from '../settings/feature-gate';
import { settingsService } from '../settings/settings.service';

import { lineChecksAtDelivery, lineGiftProductCode, lineGiftShop, lineStickerProductCode, lineThemeProductCode } from './line-product';
import { queueLineCheckoutFailure } from './line-order-alerts';
import { PRICE_CHECK_FIELDS, queuedStickerCoins, rememberCheckedCoins, runLineStickerPriceChecks, runSingleLinePriceCheck, type PriceCheck } from './line-sticker-price-checks';
import { checkedLineRecipient, encryptLineDelivery, lineRecipientCapabilities, presentMessage, verifyLineRecipient } from './line-recipient';
import { queueNethinatBalanceAlert, readNethinatBalance, syncNethinatRates } from './nethinat.connection';
import { browseNethinatExtra, browseNethinatStickers, browseNethinatThemes, extraLineId, lineStickerCode, lookupNethinatExtra, lookupNethinatSticker, lookupNethinatTheme, type ExtraLineKind, type PublicLineSticker } from './nethinat.catalog';
import { browseLineStore, getLinePreviews, linePreviewKind, lookupLineStore, searchLineStore, type LineStickerPreview } from './line-store.catalog';

const productInput = z.object({
  product: z.string().trim().max(500),
  name: z.string().trim().min(1).max(120),
  coins: z.number().int().min(1).max(999999),
  image_url: z.string().trim().max(500).regex(/^https:\/\/stickershop\.line-scdn\.net\/[A-Za-z0-9._/-]+(?:\?[^\s]*)?$/).nullable(),
  active: z.boolean(),
  linked_catalog: z.boolean().optional(),
});
const checkoutInput = z.object({
  product_code: lineGiftProductCode,
  recipient_token: z.string().max(2048).optional(),
  recipient_link: z.string().trim().max(128).optional(),
  present_message: presentMessage.optional(),
  price_satang: z.number().int().positive().max(100_000_000),
  request_id: z.uuid(),
});
const margin = z.number().int().min(0).max(100_000).nullable();
const priceInput = z.object({
  coins: z.number().int().min(1).max(999999),
  retail_markup_satang: margin,
  reseller_markup_satang: margin,
}).refine(({ retail_markup_satang: retail, reseller_markup_satang: reseller }) =>
  reseller === null || (retail !== null && reseller <= retail), 'ยอดบวกตัวแทนต้องไม่เกินยอดบวกขายปลีก');
const plannedPriceInput = z.object({
  coins: z.number().int().min(1).max(999999),
  pending_retail_satang: z.number().int().min(1).max(100_000_000),
  pending_reseller_satang: z.number().int().min(1).max(100_000_000),
}).refine(row => row.pending_reseller_satang <= row.pending_retail_satang, 'ราคาตัวแทนต้องไม่เกินราคาปลีก');

type Rate = { coins: number; cost_satang: number | null; retail_markup_satang: number | null;
  reseller_markup_satang: number | null; checked_at: string | null; previous_cost_satang: number | null;
  cost_changed_at: string | null; pending_retail_satang: number | null; pending_reseller_satang: number | null };
type Sticker = Pick<PublicLineSticker, 'product_code' | 'name' | 'coins' | 'image_url'> & { active: boolean; linked_catalog: boolean; catalog_auto: boolean };
const PRODUCT_FIELDS = 'product_code,name,coins,image_url,active,linked_catalog,catalog_auto';
const RATE_FIELDS = 'coins,cost_satang,retail_markup_satang,reseller_markup_satang,checked_at,previous_cost_satang,cost_changed_at,pending_retail_satang,pending_reseller_satang';

function currentRate(rate?: Rate) {
  return rate?.checked_at != null && Date.parse(rate.checked_at) > Date.now() - 900_000;
}

const rateReasons = {
  awaiting_markup: 'ร้านยังไม่ได้ตั้งราคาขายสำหรับจำนวนเหรียญของชุดนี้',
  awaiting_cost: 'ยังไม่มีราคาทุนล่าสุดสำหรับชุดนี้ กรุณาลองใหม่ภายหลัง',
  price_review: 'ร้านตั้งราคาไว้แล้ว กำลังรอต้นทุนที่ตรงกับราคาขาย',
};
type RatePriceReason = keyof typeof rateReasons;
type MissingPriceReason = RatePriceReason | 'verify_on_select' | 'not_for_sale' | 'provider_unavailable';
type MissingPrice<R extends MissingPriceReason = MissingPriceReason> = { price_status: R; price_satang: null };
type ConfirmedPrice = { price_status: 'priced'; price_satang: number };
type StickerPrice = ConfirmedPrice | MissingPrice;

function missingPrice<R extends MissingPriceReason>(price_status: R): MissingPrice<R> {
  return { price_status, price_satang: null };
}

function ratePrice(rate: Rate | undefined, reseller: boolean): ConfirmedPrice | MissingPrice<RatePriceReason> {
  if (rate?.pending_retail_satang != null) return missingPrice('price_review');
  if (rate?.retail_markup_satang == null) return missingPrice('awaiting_markup');
  if (rate.cost_satang == null || !currentRate(rate)) return missingPrice('awaiting_cost');
  const markup = reseller ? rate.reseller_markup_satang ?? rate.retail_markup_satang : rate.retail_markup_satang;
  return { price_status: 'priced', price_satang: rate.cost_satang + markup };
}

const priceCheckCode = z.union([lineStickerProductCode, lineThemeProductCode]);
const priceCheckQuery = z.object({
  q: z.string().trim().max(120).optional(),
  kind: z.enum(['all', 'sticker', 'theme']).default('all'),
  filter: z.enum(['all', 'attention', 'waiting', 'unavailable']).default('all'),
  page: z.coerce.number().int().min(1).max(9999).default(1),
});
const priceCheckPageSize = 15;

async function priceCheckContext() {
  const configured = unwrap(await db().from('nethinat_credentials').select('id').limit(1)).length > 0;
  const rates = await loadRates(configured);
  return { rates: new Map(rates.map(rate => [rate.coins, rate])), configured,
    freshSince: new Date(Date.now() - 3_600_000).toISOString() };
}

function describePriceCheck(row: PriceCheck, context: Awaited<ReturnType<typeof priceCheckContext>>) {
  const { lease, ...check } = row;
  const running = Boolean(lease && Date.parse(check.next_at) > Date.now());
  const fresh = row.status === 'confirmed' && row.coins !== null && row.checked_at && row.checked_at >= context.freshSince;
  const price_status = !context.configured ? 'provider_unavailable' : running ? 'running'
    : fresh ? ratePrice(context.rates.get(row.coins!), false).price_status
      : row.status === 'confirmed' ? 'pending' : row.status;
  return { ...check, kind: lineGiftShop(row.product_code) === 'themeshop' ? 'theme' as const : 'sticker' as const, price_status };
}

function checkoutStatus(settings: Awaited<ReturnType<typeof settingsService.getPublic>>, configured: boolean, atDelivery = false) {
  if (settings.maintenance?.enabled || settings.maintenance?.orders_paused) return 'orders_paused';
  if (settings.features?.wallet === false) return 'wallet_disabled';
  if (!configured) return 'provider_unavailable';
  if (!atDelivery && !lineRecipientCapabilities().available) return 'recipient_verification_unavailable';
  return 'open';
}

async function localSticker(code: string) {
  const [product] = unwrap<Sticker[]>(await db().from('line_sticker_catalog').select(PRODUCT_FIELDS).eq('product_code', code).limit(1));
  return product;
}

async function stickerRate(coins: number) {
  const [rate] = unwrap<Rate[]>(await db().from('line_sticker_rates').select(RATE_FIELDS).eq('coins', coins).limit(1));
  return rate;
}

async function verifiedLookup(code: string) {
  try {
    return await lookupNethinatSticker(code);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, 'line_sticker_catalog_unavailable', 'ตรวจข้อมูลสติกเกอร์กับ Nethinat ไม่สำเร็จ กรุณาลองใหม่');
  }
}

async function verifiedStoreSticker(code: string, fresh = false) {
  const store = await lookupLineStore(code, fresh).catch(() => {
    throw new AppError(502, 'line_sticker_catalog_unavailable', 'ตรวจสอบสินค้ากับ LINE STORE ไม่สำเร็จ กรุณาลองใหม่');
  });
  if (!store?.gift_available) throw errors.conflict('line_sticker_unavailable', 'LINE STORE ยังไม่เปิดให้ส่งสติกเกอร์ชุดนี้');
  const { coins } = await verifiedLookup(code);
  return { name: store.name.slice(0, 120), image_url: store.image_url, coins };
}

async function verifiedTheme(code: string) {
  try {
    return await lookupNethinatTheme(code);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, 'line_sticker_catalog_unavailable', 'ตรวจข้อมูลธีมกับ Nethinat ไม่สำเร็จ กรุณาลองใหม่');
  }
}

async function verifiedExtra(code: string) {
  try {
    return await lookupNethinatExtra(code);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, 'line_sticker_catalog_unavailable', 'ตรวจข้อมูลสินค้ากับ Nethinat ไม่สำเร็จ กรุณาลองใหม่');
  }
}

export async function refreshLineStickerRates({ checkCredit = false } = {}) {
  const credentials = unwrap(await db().from('nethinat_credentials').select('id').limit(1));
  if (!credentials.length) return { updated: 0 };
  const { balance, rates } = await readNethinatBalance();
  if (rates.length) await syncNethinatRates(rates);
  return { updated: rates.length, telegramRef: checkCredit ? await queueNethinatBalanceAlert(balance) : null };
}

let pendingRates: ReturnType<typeof refreshLineStickerRates> | undefined;
let lastRateRefreshAttempt = 0;

async function refreshExpiredRates() {
  if (!pendingRates && Date.now() - lastRateRefreshAttempt >= 60_000) {
    lastRateRefreshAttempt = Date.now();
    pendingRates = refreshLineStickerRates().finally(() => { pendingRates = undefined; });
  }
  return pendingRates;
}

/**
 * อ่านเรทเหรียญสำหรับแสดงราคา — ถ้าระดับที่ตั้งราคาขายไว้มีทุนเกิน 15 นาที ดึงทุนใหม่จาก Nethinat ก่อน
 * หน้าร้านจึงไม่ต้องรอ cron line-sticker-rates (jobs/index.ts) · รอ Nethinat สูงสุด 5 วินาที ไม่ทันก็ใช้เรทเดิม
 * ใช้ใน: catalog · priceGiftCards (ธีม/อิโมจิ/เมโลดี้) · priceCheckContext (แนะนำ/คิวตรวจราคา)
 */
async function loadRates(configured: boolean) {
  const rates = unwrap<Rate[]>(await db().from('line_sticker_rates').select(RATE_FIELDS));
  const stale = rates.some(rate => rate.retail_markup_satang != null && rate.pending_retail_satang == null && !currentRate(rate));
  if (!configured || !stale) return rates;
  const refreshed = await Promise.race([
    refreshExpiredRates()?.then(() => true).catch(() => false),
    new Promise<false>(resolve => setTimeout(resolve, 5_000, false)),
  ]);
  return refreshed ? unwrap<Rate[]>(await db().from('line_sticker_rates').select(RATE_FIELDS)) : rates;
}

let lastPriceCheckKick = 0;

/**
 * มีลูกค้าเปิดหน้าร้าน → ตรวจจำนวนเหรียญในคิวต่ออีกรอบ (ครั้งละ 24 ชุด) หลังตอบลูกค้าแล้ว (after)
 * ชุดที่ยังขึ้น "เปิดชุดเพื่อดูราคา" จะได้ราคาเองเมื่อเปิดหน้าครั้งถัดไป ไม่ต้องรอ cron line-sticker-rates
 * ทำได้นาทีละครั้งต่อเครื่อง · เรียกนอก request (เช่นเทสต์) = ข้าม
 */
function kickPriceChecks() {
  if (Date.now() - lastPriceCheckKick < 60_000) return;
  lastPriceCheckKick = Date.now();
  try {
    after(() => runLineStickerPriceChecks().then(() => undefined)
      .catch(() => logger.warn('line_sticker.price_checks_failed')));
  } catch {
    // ไม่ได้อยู่ใน request ของ Next.js
  }
}

type BrowseResult = { products: LineStickerPreview[]; hasMore: boolean };

async function browseLineStoreCatalog(search: string, code: string | undefined, page: number, group?: 'bestseller' | 'new'): Promise<BrowseResult> {
  if (!code) return search ? searchLineStore(search, page) : browseLineStore(page, group);
  const product = await lookupLineStore(code);
  return { products: product ? [product] : [], hasMore: false };
}

async function browseStorefront(search: string, code: string | undefined, page: number, group?: 'bestseller' | 'new'): Promise<BrowseResult> {
  // แยกผลจาก LINE Store และ Nethinat เพื่อให้ต้นทางหนึ่งล่มแล้วอีกต้นทางยังแสดงสินค้าได้
  const [lineResult, partnerResult] = await Promise.allSettled([
    browseLineStoreCatalog(search, code, page, group),
    code ? lookupNethinatSticker(code).then(product => [product]) : browseNethinatStickers(search),
  ]);
  const line = lineResult.status === 'fulfilled' ? lineResult.value : null;
  const partner = partnerResult.status === 'fulfilled' ? partnerResult.value : null;

  // ถ้า LINE Store ล่มแต่ Nethinat ยังตอบ ให้ใช้ข้อมูล Partner เป็นรายการสำรองทันที
  if (!line) {
    if (partner?.length) return { products: partner, hasMore: false };
    throw new Error('line_sticker_catalog_unavailable');
  }
  if (!line.products.length && partner?.length) return { products: partner, hasMore: false };
  // เมื่อรายการจาก Nethinat โหลดไม่ได้ ยังใช้ผลตรวจเหรียญที่ไม่หมดอายุได้
  const coins = new Map((partner ?? []).map(item => [item.product_code, item.coins] as const));
  const checked = await queuedStickerCoins(line.products.map(item => item.product_code), coins,
    new Map(line.products.map(item => [item.product_code, item.name])));
  return { products: line.products.map(item => ({ ...item, coins: coins.get(item.product_code) ?? checked.get(item.product_code) ?? null })), hasMore: line.hasMore };
}

const extraPageSize = 24;
const catalogPage = (page?: string) => /^[1-9]\d{0,3}$/.test(page ?? '') ? Number(page) : 1;

async function priceGiftCards<T extends { id: string; coins: number | null }>(actor: Actor | null, kind: ExtraLineKind | 'theme', items: T[]) {
  const codes = items.map(({ id }) => kind === 'theme' ? id : `${kind}-${id}`);
  const [keys, settings, listings] = await Promise.all([
    db().from('nethinat_credentials').select('id').limit(1),
    settingsService.getPublic(),
    codes.length ? db().from('line_sticker_catalog').select(PRODUCT_FIELDS).in('product_code', codes).then(result => unwrap<Sticker[]>(result)) : [],
  ]);
  const reseller = actor?.roles.includes('reseller') ?? false;
  const configured = unwrap(keys).length > 0;
  // ทุนหมดอายุ → ดึงใหม่จาก Nethinat ก่อนคิดราคา (loadRates)
  const rates = new Map((await loadRates(configured)).map(rate => [rate.coins, rate]));
  const overrides = new Map(listings.map(product => [product.product_code, product]));
  const products = items.map((item, index) => {
    const product_code = codes[index]!;
    const local = overrides.get(product_code);
    let pricing: StickerPrice;
    if (!configured) pricing = missingPrice('provider_unavailable');
    else if (local && !local.active) pricing = missingPrice('not_for_sale');
    else if (item.coins === null) pricing = missingPrice('verify_on_select');
    else if (local && !local.catalog_auto && local.coins !== item.coins) pricing = missingPrice('price_review');
    else pricing = ratePrice(rates.get(item.coins), reseller);
    return { ...item, product_code, ...pricing };
  });
  return { reseller, checkout_status: checkoutStatus(settings, configured, kind !== 'theme'), products };
}

export const lineStickers = {
  async previews(actor: Actor | null, kind: z.infer<typeof linePreviewKind>, pageParam = '', query = '', item?: string) {
    await channelService.assertOn('line-stickers');
    const search = query.trim().slice(0, 500);
    if (kind === 'theme') {
      kickPriceChecks();
      const [official, partner] = await Promise.all([
        getLinePreviews(kind, catalogPage(pageParam), search, item),
        browseNethinatThemes(search).catch(() => new Map<string, number>()),
      ]);
      const checked = await queuedStickerCoins(official.products.map(product => product.id), partner,
        new Map(official.products.map(product => [product.id, product.name])));
      const cards = await priceGiftCards(actor, kind, official.products.map(product => ({
        ...product, coins: partner.get(product.id) ?? checked.get(product.id) ?? null,
      })));
      return { ...official, ...cards };
    }

    const direct = extraLineId(kind, search);
    const page = direct ? 1 : catalogPage(pageParam);
    const [official, partner] = await Promise.all([
      getLinePreviews(kind, page, direct ? '' : search, item ?? direct),
      browseNethinatExtra(kind, search).catch(() => null),
    ]);
    const firstPage = page > 1 && partner?.length ? await getLinePreviews(kind, 1, search) : official;
    const firstIds = new Set(firstPage.products.map(product => product.id));
    const byId = new Map(partner?.map(product => [product.id, product]));
    const start = (page - 1) * extraPageSize;
    const extras = (partner ?? []).filter(product => direct || !firstIds.has(product.id));
    const extraIds = new Set(extras.map(product => product.id));
    const featured = extras.slice(start, start + extraPageSize);
    const featuredIds = new Set(featured.map(product => product.id));
    const previews = new Map(official.products.map(product => [product.id, product]));
    // ใช้ข้อมูลเหรียญจาก Nethinat กับชุดที่ LINE Store แสดง และเสริมชุดที่ยังไม่อยู่ในหน้าแรก
    const items = featured.map(product => {
      const preview = previews.get(product.id);
      return { ...product, image_url: preview?.image_url ?? product.image_url, author: preview?.author ?? product.author };
    });
    const officialCards = direct ? [official.selected].filter(product => product?.id === direct) : official.products;
    for (const preview of officialCards) {
      if (!preview || featuredIds.has(preview.id) || (page > 1 && (firstIds.has(preview.id) || extraIds.has(preview.id)))) continue;
      const matched = byId.get(preview.id);
      items.push({ ...preview, image_url: preview.image_url ?? matched?.image_url ?? null,
        author: preview.author ?? matched?.author ?? null, coins: matched?.coins ?? null, preview_url: null });
    }
    const cards = await priceGiftCards(actor, kind, items);
    return { ...official, ...cards, page,
      catalog_available: official.catalog_available || partner !== null,
      has_more: !direct && page < 9999 && (official.has_more || start + extraPageSize < extras.length),
      products: cards.products.toSorted((a, b) => Number(b.price_satang !== null) - Number(a.price_satang !== null)) };
  },

  async melodies(actor: Actor | null, query = '', pageParam = '') {
    await channelService.assertOn('line-stickers');
    const search = query.trim().slice(0, 150);
    const page = extraLineId('melody', search) ? 1 : catalogPage(pageParam);
    const discovered = await browseNethinatExtra('melody', search).catch(() => null);
    const start = (page - 1) * extraPageSize;
    const cards = await priceGiftCards(actor, 'melody', discovered?.slice(start, start + extraPageSize) ?? []);
    return { ...cards, page, catalog_available: discovered !== null,
      has_more: page < 9999 && start + extraPageSize < (discovered?.length ?? 0) };
  },

  async catalog(actor: Actor | null, query = '', source?: string, pageParam?: string, tab?: string) {
    await channelService.assertOn('line-stickers');
    const search = query.trim().slice(0, 500);
    const code = lineStickerCode(search);
    const storefront = source === 'storefront';
    if (storefront) kickPriceChecks();
    const browse = storefront || source === 'line-store' || source === 'nethinat';
    const group = tab === 'bestseller' || tab === 'new' ? tab : undefined;
    const page = !code && (storefront || source === 'line-store') && /^[1-9]\d{0,3}$/.test(pageParam ?? '') ? Number(pageParam) : 1;
    const loadPreviews = async (): Promise<BrowseResult | null> => {
      if (storefront) return browseStorefront(search, code, page, group);
      if (source === 'line-store') return browseLineStoreCatalog(search, code, page, group);
      if (source === 'nethinat') return { products: await browseNethinatStickers(code ?? search), hasMore: false };
      return null;
    };
    let request = db().from('line_sticker_catalog').select(PRODUCT_FIELDS).eq('active', true).not('product_code', 'like', '%-%').order('name').limit(100);
    if (code) request = request.eq('product_code', code);
    else if (search) request = request.ilike('name', `%${search.replace(/[\\_%]/g, '\\$&')}%`);
    const [products, [configured, availableRates], previews, settings] = await Promise.all([
      // เก็บรายการที่ผู้ดูแลเคยบันทึกไว้ไว้เป็น fallback เมื่อแคตตาล็อกภายนอกไม่ตอบ
      request.then(result => unwrap<Sticker[]>(result)),
      // มีคีย์ Nethinat แล้วค่อยอ่านเรท (ทุนหมดอายุ → loadRates ดึงใหม่ให้เอง) ทำคู่กับโหลดแคตตาล็อก
      db().from('nethinat_credentials').select('id').limit(1)
        .then(async result => { const ok = unwrap(result).length > 0; return [ok, await loadRates(ok)] as const; }),
      loadPreviews().catch(() => null),
      settingsService.getPublic(),
    ]);
    const feed = previews?.products;
    const rates = new Map(availableRates.map((rate) => [rate.coins, rate]));
    const reseller = actor?.roles.includes('reseller') ?? false;
    const manual = new Map(products.map(product => [product.product_code, product]));
    if (feed?.length) {
      // การเปิดหรือปิดขายของร้านมีผลกับชุดที่ตรงกันใน LINE STORE
      const overrides = unwrap<Sticker[]>(await db().from('line_sticker_catalog').select(PRODUCT_FIELDS)
        .in('product_code', feed.map(product => product.product_code)));
      overrides.forEach(product => manual.set(product.product_code, product));
    }
    const toCard = (product: Omit<Sticker, 'coins'> & { coins: number | null }, remote?: LineStickerPreview) => {
      const coins = storefront ? remote?.coins ?? null : product.coins;
      const rate = coins === null ? undefined : rates.get(coins);
      const matchedCoins = storefront ? product.catalog_auto || product.coins === coins
        : !product.linked_catalog || remote?.coins == null || product.coins === remote.coins;
      let pricing: StickerPrice;
      if (!configured) pricing = missingPrice('provider_unavailable');
      else if (remote?.gift_available === false) pricing = missingPrice('not_for_sale');
      else if (coins === null) pricing = missingPrice('verify_on_select');
      else if (!product.active || (!storefront && product.catalog_auto)) pricing = missingPrice('not_for_sale');
      else if (!matchedCoins) pricing = missingPrice('price_review');
      else pricing = ratePrice(rate, reseller);
      return {
        product_code: product.product_code,
        name: storefront ? remote?.name ?? product.name : product.name,
        coins,
        active: product.active,
        linked_catalog: product.linked_catalog,
        catalog_auto: product.catalog_auto,
        image_url: storefront ? remote?.image_url ?? null : product.image_url ?? remote?.image_url ?? null,
        animation_url: remote?.animation_url ?? null,
        author: remote?.author ?? null,
        groups: remote?.groups ?? [],
        ...pricing,
      };
    };
    const cards = (feed ?? []).flatMap(remote => {
      const local = manual.get(remote.product_code);
      manual.delete(remote.product_code);
      if (local) return local.active ? [toCard(local, remote)] : [];
      return [toCard({ ...remote, active: storefront && remote.coins !== null, linked_catalog: true, catalog_auto: false }, remote)];
    });
    if (page === 1 && (!group || search) && (!storefront || !feed?.length)) {
      cards.push(...[...manual.values()].filter(product => product.active).map(product => toCard(product)));
    }
    return {
      reseller,
      catalog_available: !browse || previews !== null || (storefront && products.length > 0),
      checkout_status: checkoutStatus(settings, configured, storefront),
      page,
      has_more: page < 9999 && (previews?.hasMore ?? false),
      // แสดงชุดที่ยังไม่มีราคาไว้ด้วย เพื่อให้ลูกค้าเห็นรูป/ชื่อและลองตรวจราคาเมื่อเลือก
      products: storefront ? cards : group ? cards : cards.toSorted((a, b) => Number(b.price_satang !== null) - Number(a.price_satang !== null)),
    };
  },

  async recommendations(actor: Actor | null, value: string) {
    const code = lineStickerProductCode.parse(value);
    const { products } = await lineStickers.catalog(actor, '', 'storefront');
    const selected = products.find((product) => product.product_code === code);
    const sameFormat = (product: (typeof products)[number]) => selected != null &&
      product.groups.includes('animated') === selected.groups.includes('animated') &&
      product.groups.includes('sound') === selected.groups.includes('sound');
    const related = (product: (typeof products)[number]) =>
      Number(Boolean(selected?.author && product.author === selected.author)) * 4 +
      Number(sameFormat(product)) * 2 + Number(product.groups.includes('bestseller'));
    return products
      .filter((product) => product.product_code !== code && product.active && product.price_satang !== null)
      .toSorted((a, b) => related(b) - related(a))
      // 8 ชุด = 2 แถวบนจอกว้าง (หน้าเว็บ line-sticker-recommendations.tsx แสดง 4 คอลัมน์)
      .slice(0, 8)
      .flatMap(({ product_code, name, image_url, price_satang }) =>
        price_satang === null ? [] : [{ product_code, name, image_url, price_satang }]);
  },

  async quote(actor: Actor | null, value: string) {
    const code = lineGiftProductCode.parse(value);
    const theme = lineGiftShop(code) === 'themeshop';
    await channelService.assertOn('line-stickers');
    await assertOrdersOpen();
    await assertFeature('wallet');
    const [catalog, keys] = await Promise.all([
      localSticker(code), db().from('nethinat_credentials').select('id').limit(1),
    ]);
    if (catalog && !catalog.active) {
      throw errors.conflict('line_sticker_unavailable', 'สินค้า LINE รายการนี้ยังเปิดให้สั่งซื้อไม่ได้');
    }
    if (!unwrap(keys).length) {
      throw errors.conflict('line_sticker_unavailable', 'ร้านยังไม่พร้อมเชื่อมต่อระบบตรวจราคา LINE');
    }
    const pricedProduct = lineChecksAtDelivery(code) ? await verifiedExtra(code)
      : theme ? await verifiedTheme(code) : await verifiedStoreSticker(code);
    if (catalog && !catalog.catalog_auto && catalog.coins !== pricedProduct.coins) {
      throw errors.conflict('line_sticker_price_changed', 'จำนวนเหรียญของชุดนี้เปลี่ยน ร้านกำลังตรวจสอบราคา');
    }
    const coins = pricedProduct.coins;
    // จำเหรียญของชุดที่เปิดแล้ว → หน้ารวมขึ้นราคาชุดนี้ได้เลย (สติกเกอร์/ธีม ไม่รวมอิโมจิ/เมโลดี้) ← line-sticker-price-checks.ts
    if (!lineChecksAtDelivery(code)) {
      await rememberCheckedCoins(code, coins, 'name' in pricedProduct ? pricedProduct.name : undefined)
        .catch(() => logger.warn('line_sticker.remember_coins_failed'));
    }
    const reseller = actor?.roles.includes('reseller') ?? false;
    let pricing = ratePrice(await stickerRate(coins), reseller);
    if (pricing.price_status === 'awaiting_cost') {
      await refreshExpiredRates().catch(() => undefined);
      pricing = ratePrice(await stickerRate(coins), reseller);
    }
    if (pricing.price_satang === null) {
      throw new AppError(409, 'line_sticker_unavailable', rateReasons[pricing.price_status], { price_status: pricing.price_status });
    }
    return { product_code: code, coins, price_satang: pricing.price_satang, recipient_check: lineRecipientCapabilities(code) };
  },

  async checkRecipient(actor: Actor | null, input: unknown) {
    const customer = requireActor(actor);
    await channelService.assertOn('line-stickers');
    await assertOrdersOpen();
    await assertFeature('wallet');
    return verifyLineRecipient(customer.userId, input);
  },

  async buy(actor: Actor | null, input: unknown) {
    const customer = requireActor(actor);
    const order = checkoutInput.parse(input);
    const [previous] = unwrap<{ id: string }[]>(await db().from('orders').select('id,line_sticker_deliveries!inner(order_id)')
      .eq('user_id', customer.userId).eq('idempotency_key', order.request_id).limit(1));
    if (previous) return { order_id: previous.id };
    try {
      await channelService.assertOn('line-stickers');
      await assertOrdersOpen();
      await assertFeature('wallet');
      const atDelivery = lineRecipientCapabilities(order.product_code).mode === 'friend_link_at_delivery';
      const recipient = atDelivery ? normalizeLineFriendLink(order.recipient_link ?? '')
        : checkedLineRecipient(customer.userId, order.product_code, order.recipient_token);
      if (!recipient || (atDelivery ? order.recipient_token : order.recipient_link)) {
        throw errors.badRequest('กรุณาระบุข้อมูลผู้รับตามวิธีที่สินค้านี้รองรับ');
      }
      const theme = lineGiftShop(order.product_code) === 'themeshop';
      const catalog = await localSticker(order.product_code);
      if (catalog && !catalog.active) throw errors.conflict('line_sticker_unavailable', 'ร้านยังไม่ได้เปิดขายสินค้า LINE รายการนี้');
      const remote = lineChecksAtDelivery(order.product_code) ? await verifiedExtra(order.product_code)
        : theme ? await verifiedTheme(order.product_code) : await verifiedStoreSticker(order.product_code, true);
      const checkout = {
        p_user: customer.userId, p_email: customer.email ?? '', p_code: order.product_code,
        p_recipient_enc: encryptLineDelivery(recipient, order.present_message),
        p_price: order.price_satang, p_request: order.request_id, p_verified_coins: remote.coins,
      };
      const orderId = unwrap(!catalog || catalog.catalog_auto
        ? await db().rpc('buy_catalog_line_sticker', { ...checkout, p_name: remote.name, p_image: remote.image_url })
        : await db().rpc('buy_verified_line_sticker', checkout)) as string;
      return { order_id: orderId };
    } catch (error) {
      if (order.recipient_token || order.recipient_link) await queueLineCheckoutFailure(customer.userId, order.request_id, order.product_code, error).catch(() => undefined);
      throw error;
    }
  },

  async status(actor: Actor | null, orderId: string) {
    const customer = requireActor(actor);
    type Delivery = { status: string; note: string | null; product_code: string };
    const [order] = unwrap<{ id: string; order_no: string; line_sticker_deliveries: Delivery | Delivery[] }[]>(
      await db().from('orders').select('id,order_no,line_sticker_deliveries!inner(status,note,product_code)')
        .eq('id', z.uuid().parse(orderId)).eq('user_id', customer.userId).limit(1),
    );
    if (!order) throw errors.notFound('คำสั่งซื้อ');
    const delivery = Array.isArray(order.line_sticker_deliveries) ? order.line_sticker_deliveries[0] : order.line_sticker_deliveries;
    return { order_no: order.order_no, status: delivery?.status ?? 'queued', shop_id: lineGiftShop(delivery?.product_code ?? ''),
      product_code: delivery?.product_code ?? null,
      note: delivery?.status === 'refunded' ? delivery.note : null };
  },

  async admin(actor: Actor | null) {
    requirePermission(actor, 'settings.manage');
    const [products, rates, deliveries, priceChecks, keys] = await Promise.all([
      db().from('line_sticker_catalog').select(PRODUCT_FIELDS).not('product_code', 'like', '%-%').order('name').limit(200),
      db().from('line_sticker_rates').select(RATE_FIELDS).order('coins'),
      db().from('line_sticker_deliveries').select('order_id,status,note,partner_order_no,created_at').order('created_at', { ascending: false }).limit(25),
      db().from('line_sticker_price_checks').select('product_code,coins,status,checked_at').order('checked_at', { ascending: false, nullsFirst: true }).limit(100),
      db().from('nethinat_credentials').select('id').limit(1),
    ]);
    const availableRates = unwrap<Rate[]>(rates);
    const byCoins = new Map(availableRates.map(rate => [rate.coins, rate]));
    const configured = unwrap(keys).length > 0;
    const checks = unwrap<{ product_code: string; coins: number | null; status: string; checked_at: string | null }[]>(priceChecks);
    return { products: unwrap<Sticker[]>(products), rates: availableRates,
      price_checks: checks.map(check => ({ ...check, price_status: !configured ? 'provider_unavailable'
        : check.coins && check.checked_at && Date.parse(check.checked_at) > Date.now() - 3_600_000
          ? ratePrice(byCoins.get(check.coins), false).price_status : check.status === 'confirmed' ? 'pending' : check.status })),
      deliveries: unwrap<{ order_id: string; status: string; note: string | null; partner_order_no: string | null }[]>(deliveries) };
  },

  async priceChecks(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const { q, kind, filter, page } = priceCheckQuery.parse(input);
    const context = await priceCheckContext();
    if (filter === 'attention' && !context.configured) return { configured: false, page, page_size: priceCheckPageSize, total: 0, items: [] };
    const offset = (page - 1) * priceCheckPageSize;
    let query = db().from('line_sticker_price_checks').select(PRICE_CHECK_FIELDS, { count: 'exact' });
    if (kind === 'theme') query = query.like('product_code', '%-%');
    if (kind === 'sticker') query = query.not('product_code', 'like', '%-%');
    if (q) {
      const escaped = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      query = /^[0-9]+$|^[0-9a-f]+-[0-9a-f-]*$/i.test(q)
        ? query.ilike('product_code', escaped) : query.ilike('name', escaped);
    }
    if (filter === 'attention') {
      const priced = [...context.rates.values()].filter(rate => ratePrice(rate, false).price_status === 'priced').map(rate => rate.coins);
      query = query.eq('status', 'confirmed').gte('checked_at', context.freshSince).not('coins', 'is', null).is('lease', null);
      if (priced.length) query = query.not('coins', 'in', `(${priced.join(',')})`);
    }
    if (filter === 'waiting') query = query.or(`status.in.(pending,retry),and(status.eq.confirmed,checked_at.lt.${context.freshSince})`);
    if (filter === 'unavailable') query = query.eq('status', 'unavailable');
    const result = await query.order('next_at').order('product_code').range(offset, offset + priceCheckPageSize - 1);
    return { configured: context.configured, page, page_size: priceCheckPageSize, total: result.count ?? 0,
      items: unwrap<PriceCheck[]>(result).map(row => describePriceCheck(row, context)) };
  },

  async recheckPrice(actor: Actor | null, value: string) {
    requirePermission(actor, 'settings.manage');
    const code = priceCheckCode.parse(value);
    const context = await priceCheckContext();
    if (!context.configured) throw errors.conflict('nethinat_key_required', 'กรุณาเชื่อมต่อ Nethinat ก่อนตรวจราคา');
    const { outcome, row } = await runSingleLinePriceCheck(code);
    return { outcome, item: describePriceCheck(row, context) };
  },

  async saveProduct(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const product = productInput.parse(input);
    const code = lineStickerCode(product.product);
    if (!code) throw errors.badRequest('กรอกรหัสสติกเกอร์หรือลิงก์ LINE Store ให้ถูกต้อง');
    if (product.linked_catalog) {
      const current = await verifiedLookup(code);
      if (current.coins !== product.coins) throw errors.conflict('line_sticker_price_changed', 'จำนวนเหรียญไม่ตรงกับ Nethinat กรุณาดึงข้อมูลใหม่');
    }
    const { error } = await db().rpc('save_line_sticker_source', {
      p_code: code, p_name: product.name, p_coins: product.coins, p_image: product.image_url, p_active: product.active,
      p_linked: product.linked_catalog ?? false,
    });
    if (error) throw error;
    return { product_code: code };
  },

  async lookup(actor: Actor | null, query: unknown) {
    requirePermission(actor, 'settings.manage');
    const code = lineStickerCode(z.string().trim().max(500).parse(query));
    if (!code) throw errors.badRequest('กรอกรหัสสติกเกอร์หรือลิงก์ LINE Store ให้ถูกต้อง');
    return verifiedLookup(code);
  },

  async saveMarkup(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const row = priceInput.parse(input);
    unwrap(await db().from('line_sticker_rates').upsert({
      ...row, pending_retail_satang: null, pending_reseller_satang: null,
    }).select('coins').single());
    return { coins: row.coins };
  },

  async savePlannedPrice(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const row = plannedPriceInput.parse(input);
    unwrap(await db().from('line_sticker_rates').upsert({
      ...row, retail_markup_satang: null, reseller_markup_satang: null,
    }).select('coins').single());
    return { coins: row.coins };
  },

  async recheck(actor: Actor | null, orderId: string) {
    requirePermission(actor, 'orders.manage');
    const updated = unwrap(await db().from('line_sticker_deliveries').update({ status: 'queued', available_at: new Date().toISOString() })
      .eq('order_id', z.uuid().parse(orderId)).eq('status', 'review').select('order_id'));
    if (!updated.length) throw errors.conflict('line_sticker_not_reviewable', 'รายการนี้ไม่ได้อยู่ในสถานะรอตรวจสอบ');
    return { queued: true };
  },
};
