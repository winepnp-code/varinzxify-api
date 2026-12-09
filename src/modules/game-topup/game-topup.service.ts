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
} from './dtos/game-topup.dto';
import {
  assertPlayerRef,
  gameTopupLive,
  gameTopupSettings,
  parseWepaySku,
  wepaySku,
  wepayVariantCode,
} from './game-topup.rules';
import { needsServer, publicApiUrl, wepay } from './wepay.client';
import { wepayCredentials } from './wepay.credentials';

type GameRow = {
  company_id: string;
  name: string;
  servers: { value: string; name: string }[];
  uid_pattern: string | null;
  product: {
    id: string;
    slug: string;
    name: string;
    status: string;
    short_description: string | null;
    images: { storage_path: string; alt: string | null; sort: number }[];
    variants: {
      id: string;
      name: string;
      sale_price_satang: number;
      original_price_satang: number | null;
      provider_sku: string | null;
      active: boolean;
      sort: number;
    }[];
  } | null;
};

const GAME_COLUMNS =
  'company_id, name, servers, uid_pattern, product:products(id, slug, name, status, short_description, images:product_images(storage_path, alt, sort), variants:product_variants(id, name, sale_price_satang, original_price_satang, provider_sku, active, sort))';

/** ตัวอย่าง UID ที่แสดงใต้ช่องกรอก (อ่านจากรูปแบบของ wePAY แบบง่าย) */
function uidHint(game: Pick<GameRow, 'servers' | 'uid_pattern'>) {
  const p = game.uid_pattern ?? '';
  if (game.servers.length) return 'UID ตัวเลข แล้วเลือกเซิร์ฟเวอร์';
  if (/ \[0-9\]|\s\\d| \\d/.test(p)) return 'UID เว้นวรรค แล้วตามด้วย Zone ID เช่น 12345678 1234';
  if (/^\/\^\\d|^\/\^\[0-9\]/.test(p)) return 'UID เป็นตัวเลข';
  return 'UID ผู้เล่นตามที่แสดงในเกม';
}

function cover(images: { storage_path: string; alt: string | null; sort: number }[]) {
  return [...images].sort((a, b) => a.sort - b.sort)[0] ?? null;
}

async function listedGames() {
  const rows = unwrap(
    await db().from('game_topup_games').select(GAME_COLUMNS).order('name'),
  ) as unknown as GameRow[];
  return rows.filter(
    (g) => g.product && ['active', 'out_of_stock'].includes(g.product.status),
  );
}

export const gameTopupService = {
  // -------------------------------------------------------------------
  // หน้าร้าน
  // -------------------------------------------------------------------
  /** GET /game-topup/games — เกมที่เปิดขาย + ราคาเริ่มต้น */
  async games() {
    const live = await gameTopupLive();
    return {
      live,
      items: (await listedGames()).map((g) => {
        const prices = g.product!.variants
          .filter((v) => v.active)
          .map((v) => v.sale_price_satang);
        return {
          company_id: g.company_id,
          slug: g.product!.slug,
          name: g.product!.name,
          image: cover(g.product!.images),
          from_satang: prices.length ? Math.min(...prices) : null,
          packages: prices.length,
        };
      }),
    };
  },

  /** GET /game-topup/games/:slug — แพ็กเกจ + เซิร์ฟเวอร์ + คำแนะนำการกรอก UID */
  async game(slug: string) {
    const game = (await listedGames()).find((g) => g.product!.slug === slug);
    if (!game) throw errors.notFound('เกม');
    const p = game.product!;
    return {
      live: await gameTopupLive(),
      company_id: game.company_id,
      product_id: p.id,
      slug: p.slug,
      name: p.name,
      description: p.short_description,
      image: cover(p.images),
      servers: game.servers,
      needs_server: needsServer(game),
      uid_hint: uidHint(game),
      packages: p.variants
        .filter((v) => v.active && parseWepaySku(v.provider_sku))
        .sort((a, b) => a.sort - b.sort)
        .map((v) => ({
          variant_id: v.id,
          name: v.name,
          price_satang: v.sale_price_satang,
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
      throw errors.unprocessable('provider_unavailable', 'ระบบเติมเกมยังไม่เปิดใช้งาน');

    const { data: v } = await db()
      .from('product_variants')
      .select('id, active, delivery_mode, provider_sku, product:products(kind, status)')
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
    await assertPlayerRef(variant.provider_sku, data.player_uid, data.player_server);

    const orderId = await orderRepository.placeOrder({
      userId: a.userId,
      email: a.email ?? '',
      items: [
        {
          variant_id: data.variant_id,
          quantity: 1,
          player_uid: data.player_uid,
          ...(data.player_server ? { player_server: data.player_server } : {}),
          provider_live: true,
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
    const games = order.items.filter((i) => i.delivery_mode_snapshot === 'provider');
    const { data } = await db()
      .from('game_delivery_jobs')
      .select('order_item_id, status, refunded_satang')
      .in('order_item_id', games.length ? games.map((i) => i.id) : ['00000000-0000-0000-0000-000000000000']);
    const jobs = new Map(
      ((data ?? []) as {
        order_item_id: string;
        status: string;
        refunded_satang: number | null;
      }[]).map((j) => [j.order_item_id, j]),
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

  /** GET /admin/game-topup/catalog — เกมทั้งหมดจาก wePAY + เกมไหนนำเข้าแล้ว */
  async catalog(actor: Actor | null) {
    requirePermission(actor, 'products.manage');
    const [games, imported] = await Promise.all([
      wepay.catalog(),
      db().from('game_topup_games').select('company_id, product:products(slug, status)'),
    ]);
    const map = new Map(
      ((imported.data ?? []) as unknown as {
        company_id: string;
        product: { slug: string; status: string } | null;
      }[]).map((r) => [r.company_id, r.product]),
    );
    return games.map((g) => ({
      company_id: g.company_id,
      name: g.name,
      packages: g.packages.length,
      available: g.packages.filter((p) => p.available).length,
      min_price: g.packages.length ? Math.min(...g.packages.map((p) => p.price)) : null,
      needs_server: needsServer(g),
      imported: map.get(g.company_id) ?? null,
    }));
  },

  /** POST /admin/game-topup/import — สร้าง/อัปเดตสินค้าเกมจากข้อมูล wePAY (ราคาขาย = ทุน + กำไร %) */
  async importGame(actor: Actor | null, input: unknown) {
    const a = requirePermission(actor, 'products.manage');
    const data = gameTopupImportInput.parse(input);
    const game = (await wepay.catalog()).find((g) => g.company_id === data.company_id);
    if (!game) throw errors.notFound('เกมใน wePAY');
    const markup = data.markup_percent ?? (await gameTopupSettings()).markup_percent;

    const { data: existingRow } = await db()
      .from('game_topup_games')
      .select('product:products(id, category_id, slug, name, status, short_description)')
      .eq('company_id', game.company_id)
      .maybeSingle();
    const existing = (existingRow as unknown as {
      product: {
        id: string;
        category_id: string;
        slug: string;
        name: string;
        status: 'draft' | 'active' | 'out_of_stock' | 'archived';
        short_description: string | null;
      } | null;
    } | null)?.product ?? null;
    const categoryId = existing?.category_id ?? data.category_id;
    if (!categoryId)
      throw errors.badRequest('กรุณาเลือกหมวดหมู่สำหรับเกมนี้');

    const server = needsServer(game);
    // แพ็กเกจละ 1 variant · สินค้า 1 ชิ้นมีได้ไม่เกิน 30 แพ็กเกจ
    const variants = game.packages.slice(0, 30).map((p, i) => {
      const cost = Math.round(p.price * 100);
      return {
        code: wepayVariantCode(game.company_id, p.price),
        name: p.label.slice(0, 80),
        sale_price_satang: Math.max(cost, Math.ceil((cost * (100 + markup)) / 100)),
        cost_price_satang: cost,
        delivery_mode: 'provider' as const,
        provider_sku: wepaySku(game.company_id, p.price),
        provider_requires_server: server,
        renewable: false,
        active: p.available,
        sort: i,
      };
    });
    if (!variants.length) throw errors.unprocessable('no_packages', 'เกมนี้ไม่มีแพ็กเกจใน wePAY');

    const slug =
      existing?.slug ??
      `topup-${game.company_id.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 80);
    const saved = await productService.upsert(
      actor,
      {
        category_id: categoryId,
        slug,
        name: existing?.name ?? `เติม ${game.name}`.slice(0, 120),
        short_description:
          existing?.short_description ?? 'เติมตรงเข้า UID อัตโนมัติ ภายในไม่กี่นาที',
        kind: 'game',
        requires_uid: true,
        status: existing?.status ?? data.status,
        variants,
      },
      existing?.id,
    );
    // แพ็กเกจที่ wePAY เลิกขายแล้ว → ปิด (ไม่ลบ เพราะคำสั่งซื้อเก่าอ้างถึง)
    const codes = new Set(variants.map((v) => v.code));
    const { data: old } = await db()
      .from('product_variants')
      .select('id, code')
      .eq('product_id', saved.id)
      .like('code', 'wp_%');
    const stale = ((old ?? []) as { id: string; code: string }[])
      .filter((v) => !codes.has(v.code))
      .map((v) => v.id);
    if (stale.length)
      await db().from('product_variants').update({ active: false }).in('id', stale);

    unwrap(
      await db()
        .from('game_topup_games')
        .upsert(
          {
            company_id: game.company_id,
            provider: 'wepay',
            product_id: saved.id,
            name: game.name,
            servers: game.servers,
            uid_pattern: game.uid_pattern,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'company_id' },
        )
        .select('company_id'),
    );
    logger.info('game_topup.imported', { actor: a.userId, game: game.company_id, packages: variants.length });
    return { product_id: saved.id, slug, packages: variants.length, disabled: stale.length };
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
      if (!res.data) throw errors.conflict('job_closed', 'งานนี้จบแล้วหรือคำสั่งซื้อปิดไปแล้ว');
    }
    logger.info('game_topup.job_action', { actor: a.userId, item: itemId, action: data.action });
    return { ok: true };
  },
};
