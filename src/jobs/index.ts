import { rentalCycle } from '../modules/rental/billing';
import { logger } from '../common/logger/logger';
import { env } from '../config/env.validation';
import { db } from '../database/supabase.service';
import { checkSlip } from '../modules/payments/slip-check';
import { syncDiscordGiftCatalog } from '../modules/discord-gifts/discord-gift-catalog';
import { workDiscordGifts } from '../modules/discord-gifts/discord-gift-delivery';
import { runWepayBalance } from '../modules/game-topup/wepay-balance';
import { runWepaySync } from '../modules/game-topup/wepay-sync';
import { runGameDelivery } from '../modules/orders/game-delivery';
import { refreshLineStickerRates } from '../modules/line-stickers/line-stickers.service';
import { runLineStickerPriceChecks } from '../modules/line-stickers/line-sticker-price-checks';
import {
  runExpiryReminders,
  runPremiumReport,
} from '../modules/premium/premium.ops';
import { runOutbox } from '../modules/premium/premium.outbox';
import { fulfilWaiting } from '../modules/premium/premium.service';
import { runRetention } from '../modules/admin/retention.service';
import { runMonitor } from '../modules/admin/system-monitor';
import { runTaxInvoicePdf } from '../modules/invoices/tax-document';
import { runCreditWorker } from '../modules/wallet/credit-worker';
import { scanRestockedVariants } from '../modules/site-updates';

/**
 * Background jobs — เรียกที่ /api/cron/<job> (ต้องส่ง Authorization: Bearer <CRON_SECRET>)
 *   งานวันละครั้ง: Vercel Cron (vercel.json) · งานที่ถี่กว่านั้น: GitHub Actions (.github/workflows/cron.yml)
 *   เพราะ Vercel แผนฟรีรัน cron ได้แค่วันละครั้ง — เพิ่ม/ย้ายงานต้องแก้ 2 ไฟล์นี้ให้ตรงกัน
 * ทุก job ทำซ้ำได้อย่างปลอดภัย (idempotent) และมี timeout ของ function กำกับ
 */
export const jobs = {
  'rental-cycle': rentalCycle,
  'discord-gift-catalog': () => syncDiscordGiftCatalog(),
  'discord-gift-delivery': () => workDiscordGifts(),
  'wallet-credit': runCreditWorker,
  'deliver-game': runGameDelivery,
  'line-sticker-rates': async () => {
    const [rates, priceChecks] = await Promise.allSettled([refreshLineStickerRates({ checkCredit: true }), runLineStickerPriceChecks()]);
    if (rates.status === 'rejected') throw rates.reason;
    if (priceChecks.status === 'rejected') throw priceChecks.reason;
    return { ...rates.value, priceChecks: priceChecks.value };
  },
  /** ราคาส่ง/ส่วนลดจาก wePAY → ราคาขายตามกฎกำไร — ทุก 10 นาที (game-topup/wepay-sync.ts) */
  'wepay-sync': () => runWepaySync(),
  /** ยอดเงิน wePAY ต่ำกว่าที่ตั้ง → แจ้งทีมงาน + Telegram วันละครั้ง — ทุกชั่วโมง (game-topup/wepay-balance.ts) */
  'wepay-balance': () => runWepayBalance(),
  /** คืนสต๊อกของคำสั่งซื้อที่หมดเวลาจ่าย — ทุก 1 นาที */
  async 'release-expired'() {
    const { data, error } = await db().rpc('release_expired_reservations');
    if (error) throw error;
    return { released: data as number };
  },

  /** คิวอีเมล/แจ้งเตือนที่ยังค้าง — ทุก 1 นาที (premium/premium.outbox.ts) */
  outbox: () => runOutbox({ limit: 50 }),

  /** หน่วยสต๊อกแอปพรีเมียมในชุดที่เลยวันหมดอายุ → หมดอายุ — ทุก 15 นาที (modules/premium) */
  async 'premium-expire'() {
    const { data, error } = await db().rpc('expire_stock_units');
    if (error) throw error;
    return { expired: data as number };
  },

  /** แอปพรีเมียม: แจ้งลูกค้าก่อนสิทธิ์หมด (ในเว็บ + คิวอีเมล) — ทุกชั่วโมง (premium/premium.ops.ts) */
  'premium-reminders': () => runExpiryReminders(),
  /** แอปพรีเมียม: รายงานทางอีเมล/Telegram (ค่าตั้ง premium_ops) — วันละครั้ง 08:00 เวลาไทย */
  'premium-report': () => runPremiumReport(),
  /** แอปพรีเมียม: ส่งรายการที่จ่ายแล้วแต่รอของ เมื่อมีของ — ทุก 5 นาที (กันพลาดกรณีเติมของทางอื่น) */
  async 'premium-fulfil'() {
    return { delivered: await fulfilWaiting() };
  },

  /** ตัดดาวหมดอายุ — วันละครั้ง */
  async 'expire-stars'() {
    const { data, error } = await db().rpc('expire_stars');
    if (error) throw error;
    return { expired: data as number };
  },

  /** แจ้งเตือนแพ็กเกจใกล้หมดอายุ (3 วันก่อน) และปิดแพ็กเกจที่หมดแล้ว — วันละครั้ง */
  async 'subscription-reminders'() {
    const now = new Date();
    const soon = new Date(now.getTime() + 3 * 86_400_000).toISOString();
    const { data, error } = await db()
      .from('subscriptions')
      .select(
        'id, user_id, expires_at, variant:product_variants(name, product:products(name))',
      )
      .eq('status', 'active')
      .is('reminder_sent_at', null)
      .lte('expires_at', soon)
      .gt('expires_at', now.toISOString())
      .limit(500);
    if (error) throw error;
    const rows = (data ?? []) as unknown as {
      id: string;
      user_id: string | null;
      expires_at: string;
      variant: { name: string; product: { name: string } };
    }[];
    for (const s of rows) {
      if (s.user_id) {
        await db()
          .from('notifications')
          .insert({
            user_id: s.user_id,
            type: 'renewal',
            title: `${s.variant.product.name} ใกล้หมดอายุ`,
            body: `แพ็กเกจ ${s.variant.name} หมดอายุ ${new Date(s.expires_at).toLocaleDateString('th-TH')} ต่ออายุได้ที่แพ็กเกจของฉัน`,
            link: '/account/packages',
          });
      }
      await db()
        .from('subscriptions')
        .update({ reminder_sent_at: now.toISOString() })
        .eq('id', s.id);
    }
    const { count } = await db()
      .from('subscriptions')
      .update({ status: 'expired' }, { count: 'exact' })
      .eq('status', 'active')
      .lte('expires_at', now.toISOString());
    return { reminded: rows.length, expired: count ?? 0 };
  },

  /** ตรวจสลิปซ้ำสำหรับธนาคารที่ส่งผลล่าช้า — ทุก 5 นาที */
  async 'recheck-slips'() {
    const { data, error } = await db()
      .from('payment_slips')
      .select('id, verify_result')
      .eq('status', 'pending')
      .not('verify_result->>retry_at', 'is', null)
      .lte('verify_result->>retry_at', new Date().toISOString())
      .limit(50);
    if (error) throw error;
    let approved = 0;
    for (const row of (data ?? []) as { id: string }[]) {
      await db()
        .from('payment_slips')
        .update({ verify_result: null })
        .eq('id', row.id);
      if ((await checkSlip(row.id)).status === 'approved') approved++;
    }
    return { checked: data?.length ?? 0, approved };
  },

  /** สรุปสินค้าใกล้หมดให้แอดมิน — ทุกชั่วโมง */
  async 'low-stock-alert'() {
    const { data, error } = await db()
      .from('variant_stock')
      .select('variant_id, available, low_stock_threshold')
      .not('available', 'is', null);
    if (error) throw error;
    const low = (
      (data ?? []) as {
        variant_id: string;
        available: number;
        low_stock_threshold: number;
      }[]
    ).filter((r) => r.available <= r.low_stock_threshold);
    if (!low.length) return { low: 0 };
    const { data: staff } = await db()
      .from('user_roles')
      .select('user_id')
      .in('role_code', ['super_admin', 'admin']);
    const users = [
      ...new Set(
        ((staff ?? []) as { user_id: string }[]).map((s) => s.user_id),
      ),
    ];
    if (users.length) {
      await db()
        .from('notifications')
        .insert(
          users.map((user_id) => ({
            user_id,
            type: 'low_stock',
            title: `สินค้าใกล้หมด ${low.length} แพ็กเกจ`,
            link: `${env().SITE_URL}/admin/inventory`,
          })),
        );
    }
    return { low: low.length };
  },

  /** แจ้งสมาชิกเมื่อแพ็กเกจกลับมาพร้อมขาย — ทุก 5 นาที */
  'site-restock-updates': () => scanRestockedVariants(),

  /** ลบรูปสลิปที่ตรวจแล้ว + ประวัติเก่าตามค่าตั้ง retention — วันละครั้ง 03:30 เวลาไทย (admin/retention.service.ts) */
  cleanup: () => runRetention(),
  /** ตรวจระบบและหน้าร้าน แจ้งผู้ดูแล และช่วยระบายคิวค้าง — ทุก 5 นาที */
  monitor: () => runMonitor(),
  /** ใบกำกับภาษี: สร้าง PDF + ส่งอีเมลแนบไฟล์ที่ยังค้าง (ลองสูงสุด 3 ครั้ง) — ทุก 5 นาที (invoices/tax-document.ts) */
  'tax-invoice-pdf': () => runTaxInvoicePdf(),
} as const;

export type JobName = keyof typeof jobs;

export async function runJob(name: string) {
  if (!(name in jobs)) return null;
  const started = Date.now();
  const result = await jobs[name as JobName]();
  logger.info('job.done', { name, ms: Date.now() - started, result });
  return result;
}
