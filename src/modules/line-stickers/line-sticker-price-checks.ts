import { AppError, errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { lineGiftShop } from './line-product';
import { browseLineStore, getLinePreviews } from './line-store.catalog';
import { browseNethinatThemes, lookupNethinatSticker, lookupNethinatTheme } from './nethinat.catalog';

export type PriceCheck = { product_code: string; name: string | null; coins: number | null; checked_at: string | null;
  next_at: string; lease: string | null; status: 'pending' | 'confirmed' | 'unavailable' | 'retry'; reason: string | null };
export const PRICE_CHECK_FIELDS = 'product_code,name,coins,checked_at,status,next_at,lease,reason';
type CheckJob = { product_code: string; lease: string };

async function enqueue(codes: string[], observed?: Map<string, number>, names?: Map<string, string>) {
  if (!codes.length) return;
  const checkedAt = new Date().toISOString();
  const refreshAt = new Date(Date.now() + 55 * 60_000).toISOString();
  const { error } = await db().from('line_sticker_price_checks')
    .upsert(codes.map(product_code => {
      const coins = observed?.get(product_code) ?? null;
      return { product_code, name: names?.get(product_code) ?? null, coins, status: coins ? 'confirmed' : 'pending', checked_at: coins ? checkedAt : null,
        next_at: coins ? refreshAt : checkedAt };
    }), { ignoreDuplicates: true, onConflict: 'product_code' });
  if (error) throw error;
}

export async function queuedStickerCoins(codes: string[], observed: Map<string, number>, names?: Map<string, string>) {
  if (!codes.length) return new Map<string, number>();
  const rows = unwrap<Pick<PriceCheck, 'product_code' | 'coins' | 'checked_at' | 'status'>[]>(await db().from('line_sticker_price_checks')
    .select('product_code,coins,checked_at,status').in('product_code', codes));
  const current = new Map<string, number>();
  for (const row of rows) {
    if (row.coins && row.checked_at && row.status === 'confirmed' && Date.parse(row.checked_at) > Date.now() - 3_600_000) {
      current.set(row.product_code, row.coins);
    }
  }
  const known = new Set(rows.map(row => row.product_code));
  await enqueue(codes.filter(code => !known.has(code)), observed, names);
  return current;
}

/**
 * จำจำนวนเหรียญของชุดที่ลูกค้าเปิดดูแล้ว (ตรวจผ่าน Nethinat สำเร็จ) ← line-stickers.service.ts quote
 *   เขียนลงตารางเดียวกับคิวตรวจราคา → หน้ารวมแสดงราคาชุดนั้นได้เลย (queuedStickerCoins อายุ 1 ชม.)
 *   แล้วงานเบื้องหลัง (runLineStickerPriceChecks) ตรวจซ้ำเมื่อครบ next_at ให้ราคาไม่หาย
 *   ใช้กับสติกเกอร์/ธีมเท่านั้น · ก่อนหักเงินยังตรวจเหรียญใหม่ทุกครั้ง (placeOrder) ค่าที่จำจึงใช้แสดงผลอย่างเดียว
 *   บันทึกไม่สำเร็จไม่ทำให้การเช็กราคาของลูกค้าล้ม (ผู้เรียก .catch)
 */
export async function rememberCheckedCoins(product_code: string, coins: number, name?: string) {
  const now = Date.now();
  const { error } = await db().from('line_sticker_price_checks').upsert({
    product_code, coins, ...(name ? { name: name.slice(0, 120) } : {}), status: 'confirmed', reason: null, lease: null,
    checked_at: new Date(now).toISOString(), next_at: new Date(now + 55 * 60_000).toISOString(),
  }, { onConflict: 'product_code' });
  if (error) throw error;
}

async function verifyPriceCheck({ product_code, lease }: CheckJob) {
  let coins: number | null = null;
  let name: string | undefined;
  let status: PriceCheck['status'] = 'confirmed';
  let reason: PriceCheck['reason'] = null;
  let retryAfter = 55 * 60_000;
  try {
    const product = lineGiftShop(product_code) === 'themeshop'
      ? await lookupNethinatTheme(product_code) : await lookupNethinatSticker(product_code);
    coins = product.coins;
    name = product.name;
  } catch (error) {
    reason = error instanceof AppError && error.code === 'line_sticker_region_locked' ? 'region_locked'
      : error instanceof AppError && error.status === 404 ? 'not_found' : 'provider_retry';
    status = reason === 'provider_retry' ? 'retry' : 'unavailable';
    retryAfter = status === 'unavailable' ? 6 * 3_600_000 : 15 * 60_000;
  }
  const { error } = await db().from('line_sticker_price_checks').update({
    coins, ...(name ? { name } : {}), status, reason, checked_at: new Date().toISOString(),
    next_at: new Date(Date.now() + retryAfter).toISOString(), lease: null,
  }).eq('product_code', product_code).eq('lease', lease);
  if (error) throw error;
}

export async function runSingleLinePriceCheck(code: string) {
  const [job] = unwrap<CheckJob[]>(await db().rpc('claim_line_sticker_price_check', { p_code: code }));
  if (job) await verifyPriceCheck(job);
  const [row] = unwrap<PriceCheck[]>(await db().from('line_sticker_price_checks').select(PRICE_CHECK_FIELDS).eq('product_code', code));
  if (!row) throw errors.notFound('รายการตรวจราคา');
  const outcome = job ? 'checked' : row.lease && Date.parse(row.next_at) > Date.now() ? 'running' : 'recent';
  return { outcome, row } as const;
}

export async function runLineStickerPriceChecks() {
  // เตรียมชุดขายดีและมาใหม่ไว้ถึงแม้ยังไม่มีลูกค้าเปิดหน้า
  const [home, themes, themeCoins] = await Promise.all([
    browseLineStore(1).catch(() => null),
    getLinePreviews('theme', 1, ''),
    browseNethinatThemes().catch(() => undefined),
  ]);
  const names = new Map<string, string>([...(home?.products.map(product => [product.product_code, product.name] as const) ?? []),
    ...themes.products.map(product => [product.id, product.name] as const)]);
  await enqueue([...names.keys()], themeCoins, names);
  const jobs = unwrap<CheckJob[]>(await db().rpc('claim_line_home_price_checks', {
    p_home: home?.products.map(product => product.product_code) ?? [],
  }));
  for (let offset = 0; offset < jobs.length; offset += 4) {
    await Promise.all(jobs.slice(offset, offset + 4).map(verifyPriceCheck));
  }
  return jobs.length;
}
