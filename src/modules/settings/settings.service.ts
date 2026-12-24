import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import type { SiteSection } from '../../database';
import { db } from '../../database/supabase.service';
import { cached, invalidate } from '../../shared/cache/cache';
import { removeOwnedFiles } from '../../shared/storage/files';
import { settingPermission } from '../../shared/validators/access';
import { discordGiftEnabled } from '../discord-gifts/discord-gift-config';

import { sectionsUpdate, settingSchemas } from './dtos/settings.dto';
import type { SettingKey, StoreSettings } from './types/settings.type';

const PRIVATE_KEYS = new Set(['slip_verify', 'tax']);

// ฐานที่รันเฉพาะ migrations อาจยังไม่มีแถวจาก seed.sql
// ให้ layout หน้าร้านและหน้าเติมเงินอ่านค่าได้ โดยไม่เขียนทับค่าร้านหรือเปิดรับเงินเอง
const publicDefaults: StoreSettings = {
  store: { name: 'varinzxify', tagline: '', logo_path: null, favicon_path: null },
  theme: { primary: '#b83e78', background: '#fffbfc', mode: 'light' },
  contact: { hours: null, channels: [], floating: false },
  home_text: { hero_title: 'varinzxify', hero_subtitle: '' },
  product_display: { page_size: 24, show_stock: true, show_sold: true, default_sort: 'popular' },
  legal: { terms_md: '', privacy_md: '' },
  star_rules: { satang_per_star: 1000, expire_days: 365, review_stars: 2, referral_stars: 10, card_slots: 10 },
  // ตรงกับ featureOn() สำหรับร้านเก่าที่ยังไม่เคยตั้งค่าสวิตช์
  features: { reviews: true, rewards: true, membership: true, referrals: true, coupons: true, flash_sale: true },
  payment_info: {
    bank_name: '', account_name: '', account_no: '', accounts: [],
    promptpay: false, truemoney: false, bank_transfer: false, wallet_gift: false,
  },
};

export const settingsService = {
  /** ค่าตั้งค่าหน้าร้าน (เฉพาะที่เป็นสาธารณะ) */
  getPublic: async () => ({
    ...publicDefaults,
    ...await cached('cms:v1:settings', 120, async () => {
      const rows = unwrap(
        await db()
          .from('store_settings')
          .select('key, value')
          .eq('is_public', true),
      ) as { key: SettingKey; value: unknown }[];
      return Object.fromEntries(
        rows.filter((r) => r.value != null).map((r) => [r.key, r.value]),
      ) as Partial<StoreSettings>;
    }),
    discord_gift_available: await discordGiftEnabled(),
  }),

  /** ไทม์ไลน์ร้าน: ซื้อ (ชื่อปิดบางส่วน) สินค้าใหม่ ปรับราคา เติมสต๊อก — แคชสั้น ใกล้เคียงเรียลไทม์ */
  activity: (limit = 20) =>
    cached(`cms:v1:activity:${limit}`, 15, async () => {
      const rows = unwrap(
        await db()
          .from('activity_feed')
          .select(
            'id, kind, actor_masked, title, detail, created_at, product:products(slug)',
          )
          .order('created_at', { ascending: false })
          .limit(Math.min(Math.max(limit, 1), 50)),
      ) as unknown as {
        id: string;
        kind: 'purchase' | 'product_new' | 'product_update' | 'restock';
        actor_masked: string | null;
        title: string;
        detail: string | null;
        created_at: string;
        product: { slug: string } | null;
      }[];
      return rows;
    }),

  /** ตัวเลขสถิติร้าน (สมาชิก สินค้า สต๊อก ขายแล้ว) */
  stats: () =>
    cached('cms:v1:stats', 60, async () => {
      const { data, error } = await db().rpc('shop_stats');
      if (error) throw error;
      const row = ((data ?? []) as Record<string, number | string>[])[0] ?? {};
      return {
        members: Number(row.members ?? 0),
        products: Number(row.products ?? 0),
        in_stock: Number(row.in_stock ?? 0),
        sold: Number(row.sold ?? 0),
      };
    }),

  /** ลำดับและสถานะเปิด/ปิด Section หน้าแรก */
  getSections: () =>
    cached('cms:v1:sections', 120, async () => {
      const rows = unwrap(
        await db()
          .from('site_sections')
          .select('key, enabled, sort, settings')
          .order('sort'),
      ) as SiteSection[];
      return rows;
    }),

  /** อ่านค่าตั้งค่าหนึ่งคีย์ (รวมคีย์ที่ไม่สาธารณะ) — หลังบ้านเท่านั้น */
  async getOne(actor: Actor | null, key: string) {
    requirePermission(actor, settingPermission(key));
    if (!(key in settingSchemas)) throw errors.notFound('การตั้งค่า');
    const { data } = await db()
      .from('store_settings')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    return ((data as { value: Record<string, unknown> } | null)?.value ??
      {}) as Record<string, unknown>;
  },

  async updateSetting(actor: Actor | null, key: string, value: unknown) {
    const a = requirePermission(actor, settingPermission(key));
    if (!(key in settingSchemas)) throw errors.notFound('การตั้งค่า');
    const parsed = settingSchemas[key as SettingKey].parse(value);
    const before = (
      await db()
        .from('store_settings')
        .select('value')
        .eq('key', key)
        .maybeSingle()
    ).data as { value: Record<string, unknown> } | null;
    // ระบุ is_public ทุกครั้ง: คีย์ลับ (ตรวจสลิป ภาษี) ต้องไม่หลุดไปหน้าร้านแม้ถูกสร้างใหม่
    unwrap(
      await db()
        .from('store_settings')
        .upsert({
          key,
          value: parsed,
          is_public: !PRIVATE_KEYS.has(key),
          updated_by: a.userId,
        })
        .select('key')
        .single(),
    );
    // โลโก้/favicon ที่ถูกแทนที่: ลบไฟล์เก่าออกจาก storage (เก็บเฉพาะที่ใช้อยู่)
    if (before?.value) {
      const now = parsed as Record<string, unknown>;
      await removeOwnedFiles(
        Object.entries(before.value)
          .filter(([k, v]) => k.endsWith('_path') && v !== now[k])
          .map(([, v]) => v),
      );
    }
    await invalidate('cms:v1:*');
    // ค่าดันค้างสต๊อกเปลี่ยน → ราคา/ป้ายในแคชสินค้าต้องคิดใหม่ (products/clearance.ts)
    if (key === 'stock_push') await invalidate('catalog:v1:*');
    return parsed;
  },

  async updateSections(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'content.manage');
    const rows = sectionsUpdate.parse(input);
    unwrap(
      await db()
        .from('site_sections')
        .upsert(rows, { onConflict: 'key' })
        .select('key'),
    );
    await invalidate('cms:v1:*');
    return rows;
  },

  /** ประกาศ แบนเนอร์ FAQ — ข้อมูลเนื้อหาหน้าร้าน */
  getContent: () =>
    cached('cms:v1:content', 120, async () => {
      const now = new Date().toISOString();
      const [announcements, banners, faqs, plans, rewards] = await Promise.all([
        db()
          .from('announcements')
          .select('id, message, link')
          .eq('active', true)
          .or(`starts_at.is.null,starts_at.lte.${now}`)
          .or(`ends_at.is.null,ends_at.gt.${now}`),
        db()
          .from('banners')
          .select('id, placement, title, subtitle, image_path, link')
          .eq('active', true)
          .order('sort'),
        db()
          .from('faqs')
          .select('id, question, answer')
          .eq('active', true)
          .order('sort'),
        db()
          .from('membership_plans')
          .select(
            'code, name, price_satang, duration_days, discount_percent, star_multiplier, perks',
          )
          .eq('active', true)
          .order('sort'),
        db()
          .from('rewards')
          .select('id, name, description, stars_cost, reward_type, stock')
          .eq('active', true)
          .order('stars_cost'),
      ]);
      return {
        announcements: unwrap(announcements) as {
          id: string;
          message: string;
          link: string | null;
        }[],
        banners: unwrap(banners) as {
          id: string;
          placement: 'hero' | 'promo';
          title: string;
          subtitle: string | null;
          image_path: string | null;
          link: string | null;
        }[],
        faqs: unwrap(faqs) as {
          id: string;
          question: string;
          answer: string;
        }[],
        plans: unwrap(plans) as {
          code: string;
          name: string;
          price_satang: number;
          duration_days: number | null;
          discount_percent: number;
          star_multiplier: number;
          perks: string[];
        }[],
        rewards: unwrap(rewards) as {
          id: string;
          name: string;
          description: string | null;
          stars_cost: number;
          reward_type: string;
          stock: number | null;
        }[],
      };
    }),
};
