/**
 * ช่องทางเติมเกมโดยเฉพาะ (API แยก /api/v1/game-topup) — ภาพรวมใน README.md โฟลเดอร์นี้
 *
 * หน้าร้าน: รายชื่อเกม → แพ็กเกจของเกม → กรอก UID/เซิร์ฟเวอร์ → จ่ายด้วยยอดเงินทันที → ติดตามสถานะ
 * หลังบ้าน: สถานะการเชื่อม wePAY + ยอดเงิน, นำเข้าเกมจาก wePAY เป็นสินค้า, จัดการงานที่ค้างตรวจ
 *
 * ใช้ระบบเดิมทั้งหมด: สินค้า (kind game), place_order, กระเป๋าเงิน, คิว game_delivery_jobs
 */
import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { rateLimit } from '../../common/guards/rate-limit.guard';
import { z } from 'zod';
import { errors, unwrap } from '../../common/http/http';
import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';
import { runGameDelivery } from '../orders/game-delivery';
import { orderRepository } from '../orders/order.repository';
import { paymentService } from '../payments/payment.service';
import { productService } from '../products/product.service';
import { assertFeature, assertOrdersOpen } from '../settings/feature-gate';

import {
  gameTopupImportInput,
  gameTopupJobAction,
  gameTopupOrderInput,
  topupPricingInput,
  topupRateInput,
} from './dtos/game-topup.dto';
import { gameTopupReport } from './game-topup.report';
import {
  assertPlayerRef,
  billPackagePrice,
  checkBillInput,
  gameTopupLive,
  importedBill,
  gameTopupSettings,
  parseWepaySku,
  TYPE_META,
  wepaySku,
  wepayVariantCode,
} from './game-topup.rules';
import {
  agentPrice,
  discountFor,
  pricingRules,
  ruleFor,
  salePrice,
  WEPAY_TYPES,
  type WepayType,
  wepayRates,
} from './topup-pricing';
import {
  type BillMeta,
  needsServer,
  publicApiUrl,
  wepay,
} from './wepay.client';
import { wepayCredentials } from './wepay.credentials';
import { runWepaySync } from './wepay-sync';

/** หน้าร้านส่ง ?type=game|mobile|card|bill (ชื่อเดียวกับ products.kind) → ประเภท wePAY */
const KIND_TO_TYPE: Record<string, WepayType> = {
  game: 'gtopup',
  mobile: 'mtopup',
  card: 'cashcard',
  bill: 'billpay',
};
export function typeOfKind(kind: string | undefined): WepayType {
  return KIND_TO_TYPE[kind ?? 'game'] ?? 'gtopup';
}
const parseType = (t: string | undefined): WepayType =>
  (WEPAY_TYPES as readonly string[]).includes(t ?? '')
    ? (t as WepayType)
    : typeOfKind(t);

/** คำอธิบายสั้นของสินค้าที่นำเข้า ตามประเภท */
const SHORT_DESC: Record<WepayType, string> = {
  gtopup: 'เติมตรงเข้า UID อัตโนมัติ ภายในไม่กี่นาที',
  mtopup: 'เติมเงิน/แพ็กเสริมเข้าเบอร์มือถือทันที ตรวจเบอร์ก่อนจ่ายทุกครั้ง',
  cashcard: 'ได้รหัสบัตรทันทีหลังจ่าย ดูรหัสได้ที่ประวัติคำสั่งซื้อ',
  billpay: 'จ่ายบิลด้วยยอดเงินในกระเป๋า กรอกเลขอ้างอิงและยอดตามใบแจ้งหนี้',
};

type GameRow = {
  type: WepayType;
  company_id: string;
  name: string;
  servers: { value: string; name: string }[];
  uid_pattern: string | null;
  bill: BillMeta | null;
  product: {
    id: string;
    slug: string;
    name: string;
    status: string;
    short_description: string | null;
    sort: number;
    images: { storage_path: string; alt: string | null; sort: number }[];
    variants: {
      id: string;
      name: string;
      sale_price_satang: number;
      reseller_price_satang: number | null;
      original_price_satang: number | null;
      provider_sku: string | null;
      active: boolean;
      sort: number;
    }[];
  } | null;
};

const GAME_COLUMNS =
  'type, company_id, name, servers, uid_pattern, bill, product:products(id, slug, name, status, short_description, sort, images:product_images(storage_path, alt, sort), variants:product_variants(id, name, sale_price_satang, reseller_price_satang, original_price_satang, provider_sku, active, sort))';

/** ตัวอย่าง UID ที่แสดงใต้ช่องกรอก (อ่านจากรูปแบบของ wePAY แบบง่าย) */
function uidHint(game: Pick<GameRow, 'type' | 'servers' | 'uid_pattern'>) {
  if (game.type === 'mtopup')
    return 'เบอร์มือถือ 10 หลัก เช่น 0812345678 (ตรวจให้ถูกก่อนจ่าย)';
  if (game.type === 'cashcard') return '';
  if (game.type === 'billpay') return 'กรอกเลขอ้างอิงและยอดเงินตามใบแจ้งหนี้ให้ตรงทุกตัว';
  const p = game.uid_pattern ?? '';
  if (game.servers.length) return 'UID ตัวเลข แล้วเลือกเซิร์ฟเวอร์';
  if (/ \[0-9\]|\s\\d| \\d/.test(p))
    return 'UID เว้นวรรค แล้วตามด้วย Zone ID เช่น 12345678 1234';
  if (/^\/\^\\d|^\/\^\[0-9\]/.test(p)) return 'UID เป็นตัวเลข';
  return 'UID ผู้เล่นตามที่แสดงในเกม';
}

function cover(
  images: { storage_path: string; alt: string | null; sort: number }[],
) {
  return [...images].sort((a, b) => a.sort - b.sort)[0] ?? null;
}

async function listedGames(type?: WepayType) {
  let q = db().from('game_topup_games').select(GAME_COLUMNS);
  if (type) q = q.eq('type', type);
  const rows = unwrap(await q.order('name')) as unknown as GameRow[];
  return rows
    .filter((g) => g.product && ['active', 'out_of_stock'].includes(g.product.status))
    // ลำดับที่แอดมินจัดเอง (products.sort) · เท่ากัน = ตามชื่อเหมือนเดิม
    .sort((a, b) => a.product!.sort - b.product!.sort);
}

/** ราคาที่ผู้ชมคนนี้จ่าย: ตัวแทน + ตั้งราคาตัวแทนไว้ = ราคาตัวแทน · ที่เหลือ = ราคาปลีก (ตัดเงินจริงที่ place_order) */
const viewerPrice = (
  actor: Actor | null,
  v: { sale_price_satang: number; reseller_price_satang: number | null },
) =>
  actor?.roles.includes('reseller') && v.reseller_price_satang !== null
    ? Math.min(v.reseller_price_satang, v.sale_price_satang)
    : v.sale_price_satang;

export const gameTopupService = {
  // -------------------------------------------------------------------
  // หน้าร้าน
  // -------------------------------------------------------------------
  /** GET /game-topup/games?type=game|mobile|card — ค่ายที่เปิดขาย + ราคาเริ่มต้น (ไม่ส่ง = เกม) */
  async games(kind?: string, actor: Actor | null = null) {
    const live = await gameTopupLive();
    const type = typeOfKind(kind);
    return {
      live,
      type,
      items: (await listedGames(type)).map((g) => {
        const prices = g
          .product!.variants.filter((v) => v.active)
          .map((v) => viewerPrice(actor, v));
        return {
          company_id: g.company_id,
          slug: g.product!.slug,
          name: g.product!.name,
          sort: g.product!.sort,
          image: cover(g.product!.images),
          from_satang: prices.length ? Math.min(...prices) : null,
          packages: prices.length,
        };
      }),
    };
  },

  /** GET /game-topup/games/:slug — แพ็กเกจ + เซิร์ฟเวอร์ + คำแนะนำการกรอก UID */
  async game(slug: string, actor: Actor | null = null) {
    const game = (await listedGames()).find((g) => g.product!.slug === slug);
    if (!game) throw errors.notFound('เกม');
    const p = game.product!;
    // หน้าเว็บใช้ตัดสินใจว่าต้องแสดงช่องกรอกอะไร: uid (เกม) / phone (มือถือ) / none (บัตร)
    // bill = จ่ายบิล: ช่องเลขอ้างอิงตาม bill.refs + ช่องยอดเงิน (min–max)
    const input: 'phone' | 'none' | 'uid' | 'bill' =
      game.type === 'mtopup'
        ? 'phone'
        : game.type === 'cashcard'
          ? 'none'
          : game.type === 'billpay'
            ? 'bill'
            : 'uid';
    return {
      live: await gameTopupLive(),
      type: game.type,
      input,
      company_id: game.company_id,
      product_id: p.id,
      slug: p.slug,
      name: p.name,
      description: p.short_description,
      image: cover(p.images),
      servers: game.servers,
      needs_server: needsServer(game),
      uid_hint: uidHint(game),
      bill: game.type === 'billpay' ? game.bill : null,
      packages: p.variants
        .filter((v) => v.active && parseWepaySku(v.provider_sku))
        .sort((a, b) => a.sort - b.sort)
        .map((v) => ({
          variant_id: v.id,
          face_satang: Math.round(Number(parseWepaySku(v.provider_sku)?.amount) * 100),
          name: v.name,
          price_satang: viewerPrice(actor, v),
          original_price_satang: v.original_price_satang,
        })),
    };
  },

  /** POST /game-topup/orders — สั่ง + จ่ายด้วยยอดเงิน + ส่งเข้าคิวเติมทันที */
  async order(actor: Actor | null, input: unknown, ip: string) {
    const a = requireActor(actor);
    const limit = await rateLimit('checkout', a.userId ?? ip);
    if (!limit.ok) throw errors.tooMany(limit.retryAfterSeconds);
    const data = gameTopupOrderInput.parse(input);
    await assertOrdersOpen();
    await assertFeature('wallet');
    if (!(await gameTopupLive()))
      throw errors.unprocessable(
        'provider_unavailable',
        'ระบบเติมเกมยังไม่เปิดใช้งาน',
      );

    const { data: v } = await db()
      .from('product_variants')
      .select(
        'id, active, delivery_mode, provider_sku, product:products(kind, status)',
      )
      .eq('id', data.variant_id)
      .maybeSingle();
    const variant = v as {
      active: boolean;
      delivery_mode: string;
      provider_sku: string | null;
      product: { kind: string; status: string };
    } | null;
    if (
      !variant ||
      !variant.active ||
      variant.delivery_mode !== 'provider' ||
      !parseWepaySku(variant.provider_sku) ||
      variant.product.status !== 'active'
    )
      throw errors.conflict('variant_unavailable', 'แพ็กเกจนี้ปิดขายแล้ว');
    // บัตร: ไม่ต้องกรอก แต่ place_order ต้องมีค่า → 'CARD' · มือถือ: เก็บเบอร์ตัวเลขล้วน
    const sku = parseWepaySku(variant.provider_sku)!;
    const type = sku.type;
    // จ่ายบิล: ตรวจยอด + เลขอ้างอิงตามข้อมูลบิลที่นำเข้า → ref1 เก็บใน player_uid, ref2/3 + ยอด ส่งให้ place_order
    let billItem: { bill_amount_satang?: number; bill_refs?: { ref2?: string; ref3?: string } } = {};
    let billRef1 = '';
    if (type === 'billpay') {
      const meta = await importedBill(sku.company);
      if (!meta) throw errors.conflict('variant_unavailable', 'บิลนี้ปิดรับชำระแล้ว');
      const checked = checkBillInput(meta, {
        amount_baht: data.bill_amount,
        ref1: data.bill_ref1,
        ref2: data.bill_ref2,
        ref3: data.bill_ref3,
      });
      billRef1 = checked.ref1;
      billItem = {
        bill_amount_satang: checked.amount_satang,
        bill_refs: {
          ...(checked.ref2 ? { ref2: checked.ref2 } : {}),
          ...(checked.ref3 ? { ref3: checked.ref3 } : {}),
        },
      };
    }
    const uid =
      type === 'billpay'
        ? billRef1
        : type === 'cashcard'
        ? 'CARD'
        : type === 'mtopup'
          ? (data.player_uid ?? '').replace(/[\s-]/g, '')
          : (data.player_uid ?? '');
    if (!uid && type !== 'mtopup') throw errors.badRequest('กรุณากรอก UID'); // มือถือ: assertPlayerRef แจ้ง phone_invalid
    await assertPlayerRef(variant.provider_sku, uid, data.player_server);

    const orderId = await orderRepository.placeOrder({
      userId: a.userId,
      email: a.email ?? '',
      items: [
        {
          variant_id: data.variant_id,
          quantity: 1,
          player_uid: uid,
          ...(data.player_server ? { player_server: data.player_server } : {}),
          provider_live: true,
          ...billItem,
        },
      ],
      paymentMethod: 'wallet',
      couponCode: data.coupon_code,
      idempotencyKey: data.idempotency_key,
      holdMinutes: 15,
    });
    let order = await orderRepository.byId(orderId);
    if (!order || order.user_id !== a.userId) throw errors.notFound('คำสั่งซื้อ');
    if (order.status === 'pending') {
      // ยอดไม่พอ ฯลฯ → ยกเลิกคำสั่งซื้อ คืนสต๊อก แล้วแจ้งลูกค้า
      await paymentService.start(order).catch(async (err) => {
        await db().rpc('release_order_stock', {
          p_order: order!.id,
          p_status: 'cancelled',
        });
        throw err;
      });
      order = (await orderRepository.byId(orderId)) ?? order;
    }
    return {
      order_id: order.id,
      order_no: order.order_no,
      amount_satang: order.amount_satang,
      status: order.status,
    };
  },

  /** GET /game-topup/orders/:id — สถานะเติมเกมของคำสั่งซื้อ (เจ้าของเท่านั้น คนอื่น 404) */
  async status(actor: Actor | null, orderId: string) {
    const a = requireActor(actor);
    const order = await orderRepository.byId(orderId);
    if (!order || order.user_id !== a.userId) throw errors.notFound('คำสั่งซื้อ');
    const games = order.items.filter(
      (i) => i.delivery_mode_snapshot === 'provider',
    );
    const { data } = await db()
      .from('game_delivery_jobs')
      .select('order_item_id, status, refunded_satang')
      .in(
        'order_item_id',
        games.length
          ? games.map((i) => i.id)
          : ['00000000-0000-0000-0000-000000000000'],
      );
    const jobs = new Map(
      (
        (data ?? []) as {
          order_item_id: string;
          status: string;
          refunded_satang: number | null;
        }[]
      ).map((j) => [j.order_item_id, j]),
    );
    return {
      order_id: order.id,
      order_no: order.order_no,
      order_status: order.status,
      amount_satang: order.amount_satang,
      items: games.map((i) => ({
        name: `${i.variant.product.name} · ${i.variant.name}`,
        player_uid: i.player_uid,
        player_server: i.player_server,
        // จ่ายบิล: ยอดบิล (ไม่รวมค่าบริการ) · ประเภทอื่น = null
        bill_amount_satang: i.bill_amount_satang ?? null,
        // queued/processing = กำลังเติม · succeeded = สำเร็จ · refunded = ไม่สำเร็จ คืนเงินแล้ว · review = ทีมงานกำลังตรวจ
        status: jobs.get(i.id)?.status ?? 'queued',
        refunded_satang: jobs.get(i.id)?.refunded_satang ?? null,
      })),
    };
  },

  // -------------------------------------------------------------------
  // หลังบ้าน
  // -------------------------------------------------------------------
  /** GET /admin/game-topup/provider — ตั้งค่าครบไหม, เปิดขายไหม, ยอดเงิน wePAY */
  async provider(actor: Actor | null) {
    requirePermission(actor, 'orders.manage');
    const settings = await gameTopupSettings();
    // รหัส wePAY: จาก env หรือที่ตั้งในหลังบ้าน (wepay.credentials.ts) — ไม่ครบ = null
    const creds = await wepayCredentials().catch(() => null);
    const configured = Boolean(creds);
    let balance: number | null = null;
    let balance_error: string | null = null;
    if (creds) {
      try {
        balance = (await wepay.balance()).available;
      } catch (err) {
        balance_error = err instanceof Error ? err.message : 'ติดต่อ wePAY ไม่ได้';
      }
    }
    const { count } = await db()
      .from('game_topup_games')
      .select('company_id', { count: 'exact', head: true });
    const api = publicApiUrl();
    return {
      configured,
      source: creds?.source ?? null,
      enabled: settings.enabled,
      live: configured && settings.enabled,
      settings,
      balance_baht: balance,
      balance_error,
      games_imported: count ?? 0,
      // ไม่เปิดเผยรหัสลับ: แสดงเฉพาะรูปแบบให้เจ้าของร้านนำไปตั้งใน wePAY / เช็ก IP
      callback_url: `${api}/api/webhooks/wepay?key=••••`,
    };
  },

  /** GET /admin/game-topup/catalog?type= — ค่ายทั้งหมดจาก wePAY + นำเข้าแล้วไหม + ส่วนลด/ตัวอย่างราคา */
  async catalog(actor: Actor | null, typeParam?: string) {
    requirePermission(actor, 'products.manage');
    const type = parseType(typeParam);
    const [games, imported, rules, rates] = await Promise.all([
      wepay.catalog(type),
      db()
        .from('game_topup_games')
        .select('company_id, product:products(slug, status)')
        .eq('type', type),
      pricingRules(),
      wepayRates(),
    ]);
    const map = new Map(
      (
        (imported.data ?? []) as unknown as {
          company_id: string;
          product: { slug: string; status: string } | null;
        }[]
      ).map((r) => [r.company_id, r.product]),
    );
    return games.map((g) => {
      const discount = discountFor(rates, type, g.company_id);
      return {
        type,
        company_id: g.company_id,
        name: g.name,
        packages: g.packages.length,
        available: g.packages.filter((p) => p.available).length,
        min_price: g.packages.length
          ? Math.min(...g.packages.map((p) => p.price))
          : null,
        needs_server: needsServer(g),
        discount_percent: discount,
        // ตัวอย่าง: ยอด 100 บาท → ขาย/ทุน/กำไร ตามกฎที่ตั้งตอนนี้
        // จ่ายบิล: ราคาแพ็กเกจ = ค่าบริการต่อรายการ (ไม่ขึ้นกับยอดบิล)
        example_100:
          type === 'billpay'
            ? billPackagePrice(g.bill?.fee ?? 0, ruleFor(rules, type, g.company_id))
            : salePrice(100, discount, ruleFor(rules, type, g.company_id)),
        bill: g.bill,
        // แคตตาล็อกใหญ่เลือกยอดขายเองได้
        amounts:
          g.packages.length > 30
            ? g.packages.map((p) => ({ price: p.price, label: p.label }))
            : undefined,
        imported: map.get(g.company_id) ?? null,
      };
    });
  },

  /** POST /admin/game-topup/import — สร้าง/อัปเดตสินค้าจากข้อมูล wePAY (ราคาตามกฎกำไร topup-pricing.ts) */
  /** นำเข้าทีละชุด ปัญหารายค่ายไม่ยกเลิกงานของค่ายอื่น */
  async importBatch(actor:Actor|null,input:unknown) {
    requirePermission(actor,'products.manage');
    const params = gameTopupImportInput.pick({type:true,category_id:true,status:true}).extend({
      companies:z.array(z.string().min(1).max(60)).min(1).max(8)
    }).parse(input);
    const ready=params.status==='active' && await gameTopupLive() &&
      !!publicApiUrl()?.startsWith('https://') && await wepay.balance().then(b=>b.available>0).catch(()=>false);
    const results: {company:string;status:string;packages:number}[]=[];
    for(const company of new Set(params.companies)) {
      try {
        const saved=await gameTopupService.importGame(actor,{...params,company_id:company,status:ready?'active':'draft'});
        results.push({company,status:saved.status,packages:saved.packages});
      }catch {
        results.push({company,status:'failed',packages:0});
      }
    }
    return results;
  },

  async importGame(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'products.manage');
    const data = gameTopupImportInput.parse(input);
    const type = data.type;
    const meta = TYPE_META[type];
    const game = (await wepay.catalog(type)).find(
      (g) => g.company_id === data.company_id,
    );
    if (!game) throw errors.notFound('ค่ายใน wePAY');

    // ส่ง markup_percent มา = ตั้งกฎรายค่าย (ใช้โหมดเดิมของค่าย/ประเภท)
    if (data.markup_percent !== undefined) {
      const cur = ruleFor(await pricingRules(), type, game.company_id);
      await db()
        .from('topup_pricing')
        .upsert(
          {
            type,
            company_id: game.company_id,
            ...cur,
            markup_percent: data.markup_percent,
            updated_by: a.userId,
          },
          { onConflict: 'type,company_id' },
        );
    }
    const [rules, rates] = await Promise.all([pricingRules(), wepayRates()]);
    const rule = ruleFor(rules, type, game.company_id);
    const discount = discountFor(rates, type, game.company_id);

    const { data: existingRow } = await db()
      .from('game_topup_games')
      .select(
        'product:products(id, category_id, slug, name, status, short_description, sort, is_featured, api_enabled)',
      )
      .eq('type', type)
      .eq('company_id', game.company_id)
      .maybeSingle();
    const existing =
      (
        existingRow as unknown as {
          product: {
            id: string;
            category_id: string;
            slug: string;
            name: string;
            status: 'draft' | 'active' | 'out_of_stock' | 'archived';
            sort: number;
            is_featured: boolean;
            api_enabled: boolean;
            short_description: string | null;
          } | null;
        } | null
      )?.product ?? null;
    const categoryId = existing?.category_id ?? data.category_id;
    if (!categoryId) throw errors.badRequest('กรุณาเลือกหมวดหมู่สำหรับสินค้านี้');

    // รักษาราคาที่ผู้ดูแลปรับเองเมื่อซิงก์รายการและต้นทุนใหม่
    const oldPrices = existing ? unwrap(await db().from('product_variants')
      .select('code,sale_price_satang,wepay_synced_satang').eq('product_id',existing.id)) as
      {code:string;sale_price_satang:number;wepay_synced_satang:number|null}[] : [];
    const manual = new Map(oldPrices.filter(v=>v.wepay_synced_satang!=null && v.wepay_synced_satang!==v.sale_price_satang).map(v=>[v.code,v]));
    const syncPrices=new Map<string,number>();
    const sorted = [...game.packages].sort((x, y) => x.price - y.price);
    const picked = data.amounts
      ? sorted.filter((p) =>
          data.amounts!.some((amt) => Math.abs(amt - p.price) < 0.001),
        )
      : sorted;
    // ยอดเดียวกันซ้ำ (แพ็กเสริมคนละแบบราคาเท่ากัน) → เก็บตัวแรก เพราะ wePAY แยกแพ็กเกจด้วยราคา
    const unique = picked.filter(
      (p, i) => picked.findIndex((q) => q.price === p.price) === i,
    );

    const server = needsServer(game);
    const variants = unique.map((p, i) => {
      // จ่ายบิล: ราคาแพ็กเกจ = ค่าธรรมเนียม wePAY + ค่าบริการร้าน (ยอดบิลบวกตอนสั่ง)
      const price =
        type === 'billpay'
          ? billPackagePrice(game.bill?.fee ?? 0, rule)
          : salePrice(p.price, discount, rule);
      const code=wepayVariantCode(game.company_id,p.price,type);
      const override=manual.get(code);
      const sell=override?.sale_price_satang??price.sale_satang;
      syncPrices.set(code,override?.wepay_synced_satang??price.sale_satang);
      return {
        code,
        name: p.label.slice(0, 80),
        sale_price_satang: sell,
        cost_price_satang: price.cost_satang,
        reseller_price_satang:
          type === 'billpay' ? null : agentPrice(sell, price.cost_satang, rule),
        delivery_mode: 'provider' as const,
        provider_sku: wepaySku(game.company_id, p.price, type),
        provider_requires_server: server,
        renewable: false,
        active: p.available && sell >= price.cost_satang && sell>0,
        sort: i,
      };
    });
    if (!variants.length)
      throw errors.unprocessable('no_packages', 'ค่ายนี้ไม่มีแพ็กเกจใน wePAY');

    const slug =
      existing?.slug ??
      `${meta.slug}-${game.company_id.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(
        0,
        80,
      );
    const status=existing?.status ?? (variants.some(v=>v.active) ? data.status : 'draft');
    const saved = await productService.upsert(
      actor,
      {
        category_id: categoryId,
        slug,
        name: existing?.name ?? `${meta.label} ${game.name}`.slice(0, 120),
        short_description: existing?.short_description ?? SHORT_DESC[type],
        kind: meta.kind,
        requires_uid: type !== 'cashcard',
        status,
        // นำเข้าซ้ำ/อัปเดตราคา ต้องคงค่าที่แอดมินตั้งไว้ (ไม่ส่ง = ถูกรีเซ็ตเป็นค่าเริ่มต้น)
        sort: existing?.sort ?? 0,
        is_featured: existing?.is_featured ?? false,
        api_enabled: existing?.api_enabled ?? false,
        variants,
      },
      existing?.id,
      syncPrices,
    );
    // แพ็กเกจที่ไม่อยู่ในรายการนี้แล้ว → ปิด (ไม่ลบ เพราะคำสั่งซื้อเก่าอ้างถึง)
    const codes = new Set(variants.map((v) => v.code));
    const { data: old } = await db()
      .from('product_variants')
      .select('id, code')
      .eq('product_id', saved.id)
      .like('code', `${meta.code}_%`);
    const stale = ((old ?? []) as { id: string; code: string }[])
      .filter((v) => !codes.has(v.code))
      .map((v) => v.id);
    if (stale.length)
      await db()
        .from('product_variants')
        .update({ active: false })
        .in('id', stale);

    unwrap(
      await db()
        .from('game_topup_games')
        .upsert(
          {
            type,
            company_id: game.company_id,
            provider: 'wepay',
            product_id: saved.id,
            name: game.name,
            servers: game.servers,
            uid_pattern: game.uid_pattern,
            bill: game.bill,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'type,company_id' },
        )
        .select('company_id'),
    );
    logger.info('game_topup.imported', {
      actor: a.userId,
      type,
      game: game.company_id,
      packages: variants.length,
    });
    return {
      product_id: saved.id,
      slug,
      status,
      packages: variants.length,
      skipped: game.packages.length - variants.length,
      disabled: stale.length,
    };
  },

  // -------------------------------------------------------------------
  // กฎกำไร / ส่วนลด wePAY / ซิงก์ราคา (topup-pricing.ts, wepay-sync.ts)
  // -------------------------------------------------------------------
  /** GET /admin/game-topup/pricing — กฎกำไรทั้งหมด + ส่วนลดที่รู้ + ตัวอย่างราคา 100 บาทของแต่ละประเภท */
  async pricing(actor: Actor | null) {
    requirePermission(actor, 'products.manage');
    const [rules, rates] = await Promise.all([pricingRules(), wepayRates()]);
    return {
      rules,
      rates,
      defaults: WEPAY_TYPES.map((type) => ({
        type,
        rule: ruleFor(rules, type, '*'),
        example_100: salePrice(100, 0, ruleFor(rules, type, '*')),
      })),
    };
  },

  /** PUT /admin/game-topup/pricing — ตั้งกฎกำไร (ทั้งประเภทหรือรายค่าย) แล้วคำนวณราคาใหม่ทันที */
  async savePricing(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'products.manage');
    const data = topupPricingInput.parse(input);
    if ('reset' in data) {
      await db()
        .from('topup_pricing')
        .delete()
        .eq('type', data.type)
        .eq('company_id', data.company_id);
    } else {
      unwrap(
        await db()
          .from('topup_pricing')
          .upsert(
            {
              ...data,
              updated_by: a.userId,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'type,company_id' },
          )
          .select('type'),
      );
    }
    logger.info('game_topup.pricing_saved', {
      actor: a.userId,
      type: data.type,
      company: data.company_id,
    });
    // ราคาใหม่มีผลทันที (ไม่ถาม wePAY ใหม่ ใช้ส่วนลดที่รู้แล้ว)
    const sync = await runWepaySync({ ratesLimit: 0 });
    return { ok: true, sync };
  },

  /** PUT /admin/game-topup/rates — แอดมินกรอกส่วนลดเอง (null = ล้างค่าที่กรอก ให้ซิงก์เรียนรู้ใหม่) */
  async saveRate(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'products.manage');
    const data = topupRateInput.parse(input);
    if (data.discount_percent === null) {
      await db()
        .from('wepay_rates')
        .delete()
        .eq('type', data.type)
        .eq('company_id', data.company_id)
        .eq('source', 'admin');
    } else {
      unwrap(
        await db()
          .from('wepay_rates')
          .upsert(
            {
              type: data.type,
              company_id: data.company_id,
              discount_percent: data.discount_percent,
              source: 'admin',
              synced_at: new Date().toISOString(),
            },
            { onConflict: 'type,company_id' },
          )
          .select('type'),
      );
    }
    logger.info('game_topup.rate_saved', {
      actor: a.userId,
      type: data.type,
      company: data.company_id,
    });
    const sync = await runWepaySync({ ratesLimit: 0 });
    return { ok: true, sync };
  },

  /** POST /admin/game-topup/sync — ซิงก์ราคา/ส่วนลดจาก wePAY ตอนนี้ (ปกติ cron ทำทุก 10 นาที) */
  async sync(actor: Actor | null) {
    const a = requirePermission(actor, 'products.manage');
    const result = await runWepaySync();
    logger.info('game_topup.sync_manual', { actor: a.userId, ...result });
    return result;
  },

  /** GET /admin/game-topup/report?days= — กำไร/ต้นทุนรายวัน (game-topup.report.ts) */
  report: gameTopupReport,

  /** GET /admin/game-topup/sync-log — ประวัติการเปลี่ยนราคา 100 รายการล่าสุด */
  async syncLog(actor: Actor | null) {
    requirePermission(actor, 'products.manage');
    return unwrap(
      await db()
        .from('price_sync_log')
        .select(
          'id, type, company_id, variant_code, old_price_satang, new_price_satang, old_cost_satang, new_cost_satang, active, reason, created_at',
        )
        .order('created_at', { ascending: false })
        .limit(100),
    );
  },

  /** POST /admin/game-topup/jobs/:item — ลองใหม่ / ยืนยันว่าเติมสำเร็จ / คืนเงิน (งานที่ยังไม่จบ) */
  async jobAction(actor: Actor | null, itemId: string, input: unknown) {
    const a = requirePermission(actor, 'orders.manage');
    const data = gameTopupJobAction.parse(input);
    const { data: job } = await db()
      .from('game_delivery_jobs')
      .select('status')
      .eq('order_item_id', itemId)
      .maybeSingle();
    const status = (job as { status: string } | null)?.status;
    if (!status) throw errors.notFound('งานเติมเกม');
    if (status === 'succeeded' || status === 'refunded')
      throw errors.conflict('job_closed', 'งานนี้จบแล้ว');

    if (data.action === 'retry') {
      if (status !== 'review')
        throw errors.conflict('job_running', 'งานนี้กำลังดำเนินการอยู่');
      // ลองใหม่ด้วย dest_ref เดิม: ถ้า wePAY เคยรับไปแล้วจะตอบ "ซ้ำ" ไม่ตัดเงินซ้ำ
      await db()
        .from('game_delivery_jobs')
        .update({
          status: 'queued',
          available_at: new Date().toISOString(),
          review_reason: null,
          updated_at: new Date().toISOString(),
        })
        .eq('order_item_id', itemId)
        .eq('status', 'review');
      await runGameDelivery().catch(() => undefined);
    } else {
      const res = (await db().rpc('settle_game_delivery', {
        p_item: itemId,
        p_token: null,
        p_status: data.action === 'succeed' ? 'succeeded' : 'refunded',
        p_reference: null,
        p_note: `ทีมงาน: ${data.note}`,
        p_retry_seconds: 10,
      })) as { data: boolean | null; error: unknown };
      if (res.error) throw res.error;
      if (!res.data)
        throw errors.conflict('job_closed', 'งานนี้จบแล้วหรือคำสั่งซื้อปิดไปแล้ว');
    }
    logger.info('game_topup.job_action', {
      actor: a.userId,
      item: itemId,
      action: data.action,
    });
    return { ok: true };
  },
};
