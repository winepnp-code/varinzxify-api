/**
 * กติกากลางของการเติมเกม — ใช้ร่วมกันหลายที่:
 *   ตะกร้า (cart.service.ts), สั่งซื้อ (order.service.ts), หน้าสินค้า (product.repository.ts),
 *   คิวส่งของ (orders/game-delivery.ts), ช่องทางเติมเกมโดยตรง (game-topup.service.ts)
 */
import { errors } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { mockGameDeliveryEnabled } from '../orders/game-delivery.mock';

import { needsServer, ref1Of, uidRegex, wepayConfigured } from './wepay.client';

// ---------------------------------------------------------------------
// รหัสแพ็กเกจ (product_variants.provider_sku)
//   wepay.<ชนิด>.<รหัสเกม>.<ราคาทุนบาท>   เช่น wepay.gtopup.ROV-M.90 / wepay.gtopup.FREEFIRE.90.02
//   ราคาทุน = pay_to_amount ที่ส่งให้ wePAY (แพ็กเกจของเกมเดียวกันแยกกันด้วยราคา)
// ---------------------------------------------------------------------
export type WepaySku = { type: string; company: string; amount: string };

export function parseWepaySku(sku: string | null | undefined): WepaySku | null {
  const m =
    /^wepay\.([a-z]+)\.([A-Z0-9-]{1,30})\.(\d{1,6}(?:\.\d{1,2})?)$/.exec(
      sku ?? '',
    );
  return m ? { type: m[1]!, company: m[2]!, amount: m[3]! } : null;
}

export function wepaySku(
  company: string,
  price: number,
  type: string = 'gtopup',
) {
  return `wepay.${type}.${company}.${priceText(price)}`;
}

/** ชนิดสินค้า / คำนำหน้า slug ของแต่ละประเภท wePAY */
export const TYPE_META = {
  gtopup: { kind: 'game', slug: 'topup', label: 'เติมเกม', code: 'wp' },
  mtopup: {
    kind: 'mobile',
    slug: 'topup-mobile',
    label: 'เติมเงินมือถือ',
    code: 'wpm',
  },
  cashcard: { kind: 'card', slug: 'card', label: 'บัตร', code: 'wpc' },
} as const;

/** ค่า pay_to_ref1 ตามประเภท: เกม = "UID เซิร์ฟเวอร์" · มือถือ = เบอร์ · บัตร = 0000000000 (เอกสาร wePAY) */
export function payRef1(
  type: string,
  uid: string,
  server: string | null | undefined,
) {
  if (type === 'cashcard') return '0000000000';
  if (type === 'mtopup') return uid.replace(/\D/g, '');
  return ref1Of(uid, server);
}

/** 90 → "90" · 90.02 → "90.02" (ตรงกับที่ wePAY ใช้แยกแพ็กเกจ) */
export function priceText(price: number) {
  return Number.isInteger(price) ? String(price) : price.toFixed(2);
}

/** รหัส variant (a-z0-9_ ≤ 40) เช่น wp_rov_m_9000 (เกม) · wpm_12call_1000 (มือถือ) · wpc_tmn_5000 (บัตร) */
export function wepayVariantCode(
  company: string,
  price: number,
  type: string = 'gtopup',
) {
  const prefix = TYPE_META[type as keyof typeof TYPE_META]?.code ?? 'wp';
  return `${prefix}_${company.toLowerCase().replace(/[^a-z0-9]/g, '_')}_${Math.round(price * 100)}`.slice(
    0,
    40,
  );
}

// ---------------------------------------------------------------------
// ค่าตั้ง (store_settings key "game_topup" ไม่เปิดให้หน้าร้านอ่าน)
// ---------------------------------------------------------------------
export type GameTopupSettings = {
  enabled: boolean;
  markup_percent: number;
  review_after_minutes: number;
  low_balance_baht: number; // 0 = ไม่แจ้งยอด wePAY ต่ำ (wepay-balance.ts)
};

export async function gameTopupSettings(): Promise<GameTopupSettings> {
  const { data } = await db()
    .from('store_settings')
    .select('value')
    .eq('key', 'game_topup')
    .maybeSingle();
  const v = (data?.value ?? {}) as Partial<GameTopupSettings>;
  return {
    enabled: v.enabled === true,
    markup_percent: Number(v.markup_percent ?? 5),
    review_after_minutes: Number(v.review_after_minutes ?? 30),
    low_balance_baht: Number(v.low_balance_baht ?? 500),
  };
}

/** ขายเติมเกมจริงได้ไหม = แอดมินเปิด + ตั้งการเชื่อมต่อ wePAY แล้ว (หลังบ้านหรือ env) */
export async function gameTopupLive() {
  return (await gameTopupSettings()).enabled && (await wepayConfigured());
}

/** แพ็กเกจโหมด provider นี้ขายได้ตอนนี้ไหม (wepay = ต้องเปิดจริง · อื่นๆ = โหมดทดสอบเท่านั้น) */
export async function providerSellable(sku: string | null | undefined) {
  if (!sku) return false;
  if (parseWepaySku(sku)) return gameTopupLive();
  return mockGameDeliveryEnabled();
}

/** ธงที่ส่งเข้า place_order ต่อรายการ (provider_live = ขายจริง · provider_test = คำสั่งซื้อทดสอบ) */
export async function providerFlag(sku: string | null | undefined) {
  if (parseWepaySku(sku) && (await gameTopupLive()))
    return { provider_live: true };
  if (!parseWepaySku(sku) && mockGameDeliveryEnabled())
    return { provider_test: true };
  return {};
}

/**
 * ตรวจ UID/เซิร์ฟเวอร์ตามรูปแบบที่ wePAY กำหนดก่อนรับเงิน (กรอกผิด = ไม่ต้องรอคืนเงิน)
 * ข้อมูลเกมมาจากตาราง game_topup_games (นำเข้าที่หลังบ้าน /admin/game-topup)
 */
export async function assertPlayerRef(
  sku: string | null | undefined,
  uid: string | null | undefined,
  server: string | null | undefined,
) {
  const parsed = parseWepaySku(sku);
  if (!parsed) return;
  if (parsed.type === 'cashcard') return; // บัตร: ไม่ต้องกรอกอะไร
  if (parsed.type === 'mtopup') {
    // เติมผิดเบอร์ = เงินเข้าเบอร์คนอื่น → ตรวจเข้มก่อนรับเงิน
    if (!/^0\d{9}$/.test((uid ?? '').replace(/[\s-]/g, '')))
      throw errors.unprocessable(
        'phone_invalid',
        'เบอร์มือถือต้องเป็นตัวเลข 10 หลัก ขึ้นต้นด้วย 0',
      );
    return;
  }
  const { data } = await db()
    .from('game_topup_games')
    .select('servers, uid_pattern')
    .eq('type', parsed.type)
    .eq('company_id', parsed.company)
    .maybeSingle();
  const game = data as {
    servers: { value: string; name: string }[];
    uid_pattern: string | null;
  } | null;
  if (!game) return;
  const s = (server ?? '').trim();
  if (game.servers.length && !game.servers.some((x) => x.value === s))
    throw errors.badRequest('กรุณาเลือกเซิร์ฟเวอร์ของเกม');
  if (needsServer(game) && !s)
    throw errors.badRequest('กรุณากรอกเซิร์ฟเวอร์/โซนของเกม');
  const re = uidRegex(game.uid_pattern);
  if (re && !re.test(ref1Of(uid ?? '', s)))
    throw errors.unprocessable(
      'player_uid_invalid',
      'UID หรือเซิร์ฟเวอร์ไม่ตรงรูปแบบของเกมนี้ กรุณาตรวจอีกครั้ง',
    );
}
