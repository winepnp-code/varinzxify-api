import { z } from 'zod';
import { creditRules } from '../../wallet/credit-rules';

import { HOME_SECTIONS } from '../../../database';
import { CHANNEL_KEYS } from '../../channels/channel.registry';
import { homeDesignSchema } from '../../../shared/validators/home-design';
import { DEFAULT_BODY_FONT, DEFAULT_HEADING_FONT, THEME_FONTS } from '../../../shared/validators/theme-fonts';

export type EffectsSettings = z.infer<typeof settingSchemas.effects>;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'รูปแบบสีต้องเป็น #RRGGBB');
const url = z.url().nullable();
const monthDay = z
  .string()
  .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'รูปแบบ MM-DD');

/** ช่องทางติดต่อที่รองรับ (ไอคอนแบรนด์ฝั่งเว็บ) */
export const CONTACT_TYPES = [
  'line',
  'facebook',
  'messenger',
  'instagram',
  'tiktok',
  'discord',
  'telegram',
  'x',
  'youtube',
  'phone',
  'email',
  'website',
  'custom',
] as const;

/**
 * ธนาคาร/วอลเล็ตที่แอดมินเลือกได้ในบัญชีรับเงิน → ไอคอนและชื่อไทยอยู่ฝั่งเว็บ
 * (varinzxify-client/src/lib/banks.ts) ต้องมีรหัสครบเท่ากัน
 */
export const BANK_CODES = [
  'kbank',
  'scb',
  'bbl',
  'ktb',
  'bay',
  'ttb',
  'gsb',
  'baac',
  'ghb',
  'uob',
  'cimb',
  'kkp',
  'lhb',
  'tisco',
  'icbc',
  'ibank',
  'tcrb',
  'promptpay',
  'truemoney',
  'other',
] as const;

/** เอฟเฟคเทศกาลที่หน้าเว็บวาดได้ */
export const EFFECTS = [
  'snow',
  'christmas_tree',
  'sakura',
  'hearts',
  'fireworks',
  'lanterns',
  'water',
  'krathong',
  'halloween',
  'confetti',
  'stars',
  'bows',
  'butterflies',
  'bubbles',
  'flowers',
  'pets',
  'moon',
  'clouds',
  'royal',
  'mix',
  'heart_pulse',
  'cats',
  'rabbits',
  'bears',
  'paws',
  'bubble_burst',
] as const;

const effectStyle = z.object({
  palette: z.enum(['theme', 'pastel', 'custom']),
  color: hex,
  size: z.number().int().min(8).max(48),
  speed: z.number().int().min(25).max(200),
  count: z.number().int().min(1).max(48),
  opacity: z.number().int().min(10).max(75),
  direction: z.enum([
    'natural',
    'up',
    'down',
    'right',
    'left',
    'diagonal',
    'random',
  ]),
  area: z.enum(['edges', 'top', 'everywhere']),
});

const interactionEffect = z.object({
  enabled: z.boolean(),
  effect: z.enum(EFFECTS),
});

/** ตำแหน่ง toast และระดับการเคลื่อนไหว (ใช้ใน setting key "ui") */
export const TOAST_POSITIONS = [
  'top',
  'bottom',
  'top-right',
  'bottom-right',
] as const;
export const MOTION_LEVELS = ['full', 'calm', 'off'] as const;
/** แบบแบนเนอร์หลักหน้าแรก (setting "home_text".hero_style) */
export const HERO_STYLES = ['classic', 'carousel', 'fullwidth'] as const;
/** แบบแอนิเมชันโลโก้หัวเว็บ: 01 เผยซ้ายไปขวา · 02 ทีละตัวอักษร · 03 แสงวิ่งผ่าน (theme.logo_anim.style) */
export const LOGO_ANIM_STYLES = ['mask', 'letters', 'sweep'] as const;

export const BUTTON_EFFECTS = [
  'classic',
  'lift',
  'shine',
  'press',
  'trace',
  'icon',
  'tint',
  'pulse',
] as const;
export const CHECK_EFFECTS = [
  'native',
  'rounded',
  'outline',
  'bounce',
] as const;
export const MENU_ICONS = ['classic', 'cross', 'offset', 'compact'] as const;
export const MENU_MOTIONS = ['slide', 'fold', 'pop', 'stagger'] as const;
/** แถบเมนูล่างมือถือ: classic = แบบเดิม · matte = ทึบ · glass = กระจก (2 แบบหลังมีวงกลมลอยในรอยเว้า) */
export const TAB_BARS = ['classic', 'matte', 'glass'] as const;

/** กล่องเพลงประจำร้าน (setting key "music") → หน้าเว็บ components/music/ (MusicDock) */
export const MUSIC_POSITIONS = ['bottom-left', 'bottom-right'] as const;
/**
 * แหล่งเพลง: file = ลิงก์ไฟล์เสียงโดยตรง (MP3/OGG ไม่มีวิดีโอ) · youtube = รายการ YouTube (วิดีโอเด้งตอนเล่น)
 * melody = เมโลดี้ในตัว (เว็บสร้างเสียงเองด้วย Web Audio ไม่ต้องมีลิงก์) ← components/music/melodies.ts
 */
export const MUSIC_SOURCES = ['file', 'youtube', 'melody'] as const;
/** หน้าที่แสดงกล่องเพลง: ทุกหน้า / หน้าแรก / หน้าสินค้า+หมวดหมู่ */
export const MUSIC_PAGES = ['all', 'home', 'shop'] as const;
const musicTrack = z.object({
  // รหัสวิดีโอ YouTube 11 ตัว (หลังบ้านแปลงลิงก์ที่วางเป็นรหัสให้ ← lib/youtube.ts ฝั่งเว็บ)
  video_id: z.string().regex(/^[A-Za-z0-9_-]{11}$/, 'รหัสวิดีโอ YouTube ไม่ถูกต้อง'),
  title: z.string().trim().max(100).default(''),
});
const musicPlaylist = z.array(musicTrack).max(50).default([]);
/** รายการ id ลิงก์เมนู (ไม่ซ้ำ) ← channels.header_tabs / home_chips */
const navLinkIds = (max: number) =>
  z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/))
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, 'ลิงก์ซ้ำกัน');

export const settingSchemas = {
  home_design: homeDesignSchema,
  auth_providers: z.object({
    google: z.boolean().default(true),
    discord: z.boolean().default(true),
    facebook: z.boolean().default(true),
  }),
  // หน้าตา & การเคลื่อนไหว: แอดมินเลือกที่ /admin/settings/ui → เว็บอ่านใน layout.tsx (UiProvider)
  // ทุกช่องมีค่าเริ่มต้น: เพิ่มช่องใหม่ในอนาคตได้ ข้อมูลเก่าไม่พัง
  ui: z.object({
    // ชื่อตัวโหลด เก็บเป็นข้อความ: เว็บเพิ่มแบบใหม่ได้โดยไม่ต้องแก้ API (ไม่รู้จัก → ใช้ค่าเริ่มต้น)
    loader: z
      .string()
      .regex(/^[a-z0-9-]{1,40}$/, 'ชื่อตัวโหลดไม่ถูกต้อง')
      .default('orbit'),
    toast_position: z.enum(TOAST_POSITIONS).default('top'),
    toast_duration: z.number().int().min(2000).max(10_000).default(4000),
    motion: z.enum(MOTION_LEVELS).default('full'),
    button_effect: z.enum(BUTTON_EFFECTS).default('classic'),
    check_effect: z.enum(CHECK_EFFECTS).default('native'),
    menu_icon: z.enum(MENU_ICONS).default('classic'),
    menu_motion: z.enum(MENU_MOTIONS).default('slide'),
    route_progress: z.boolean().default(true),
    overlay_blur: z.boolean().default(true),
    // ปุ่มลอยหน้าร้าน (ติดต่อ/เพลง/เอฟเฟค) → varinzxify-client components/layout/floating-dock.tsx
    // แยกจอคอม (กว้าง ≥1024px) กับมือถือ/แท็บเล็ต · floating_hide = ลูกค้ากดซ่อนปุ่มลอยได้ (จำในเครื่อง)
    floating_desktop: z.boolean().default(true),
    floating_mobile: z.boolean().default(true),
    floating_hide: z.boolean().default(true),
    // หน้าตาแถบเมนูล่างมือถือ → varinzxify-client components/layout/mobile-bottom-nav.tsx
    tab_bar: z.enum(TAB_BARS).default('classic'),
  }),
  // กล่องเพลงประจำร้าน: แอดมินวางลิงก์ YouTube ที่ /admin/settings/music
  // → หน้าเว็บ (main)/layout.tsx แสดง MusicDock (components/music/) ปุ่มเล็ก + วิดีโอเด้งตอนเล่น
  music: z.object({
    enabled: z.boolean().default(false),
    // แหล่งเพลง (ค่าเริ่ม youtube = ร้านเดิมไม่เปลี่ยน) · file/melody = ปุ่มเครื่องดนตรี 7 แบบ + แผงเพลง ลูกค้ากดเล่นเอง
    source: z.enum(MUSIC_SOURCES).default('youtube'),
    // ลิงก์ไฟล์เสียงโดยตรง (https เท่านั้น กันเนื้อหาปนบนหน้า https) + ชื่อเพลงที่แสดง
    audio_url: z
      .url()
      .max(500)
      .refine((u) => u.startsWith('https://'), 'ลิงก์ไฟล์เสียงต้องขึ้นต้นด้วย https://')
      .nullable()
      .default(null),
    audio_title: z.string().trim().max(80).default(''),
    // เครื่องดนตรี (แหล่ง file) เก็บเป็นข้อความ: เพิ่มแบบใหม่ที่เว็บได้เลย (components/music/instruments.ts)
    instrument: z
      .string()
      .regex(/^[a-z0-9-]{1,30}$/, 'ชื่อเครื่องดนตรีไม่ถูกต้อง')
      .default('gramophone'),
    // โน้ต ♪ ♫ ลอยตอนเพลงเล่น
    floating_notes: z.boolean().default(true),
    // สีปุ่มเพลง: theme = สีตามธีม หรือ #RRGGBB
    tint: z
      .string()
      .regex(/^(theme|#[0-9a-fA-F]{6})$/, 'สีปุ่มเพลงไม่ถูกต้อง')
      .default('theme'),
    pages: z.enum(MUSIC_PAGES).default('all'),
    // ทำนองของแหล่ง melody: auto = ตามเครื่องดนตรี หรือชื่อทำนอง (ทะเบียน components/music/melodies.ts)
    melody: z
      .string()
      .regex(/^[a-z0-9-]{1,30}$/, 'ชื่อทำนองไม่ถูกต้อง')
      .default('auto'),
    // แบบแผงเพลง (แหล่ง file/melody) เก็บเป็นข้อความ: เพิ่มแบบใหม่ที่เว็บได้เลย (components/music/panels/registry.ts)
    panel: z
      .string()
      .regex(/^[a-z0-9-]{1,30}$/, 'ชื่อแบบแผงเพลงไม่ถูกต้อง')
      .default('minimal'),
    // แบบกล่องเพลง เก็บเป็นข้อความ: เว็บเพิ่มแบบใหม่ได้โดยไม่ต้องแก้ API (ทะเบียน components/music/skins/registry.ts)
    style: z
      .string()
      .regex(/^[a-z0-9-]{1,30}$/, 'ชื่อแบบกล่องเพลงไม่ถูกต้อง')
      .default('vinyl'),
    // เล่นเองเมื่อเปิดเว็บ (ปิด = โหลด YouTube เมื่อลูกค้ากดปุ่มเท่านั้น เว็บเบาสุด)
    autoplay: z.boolean().default(true),
    // รูปปกแผ่นเสียง: อัปโหลด (ลงท้าย _path → settings.service ลบไฟล์เก่าให้) หรือลิงก์รูป/Google Drive
    cover_path: z.string().max(300).nullable().default(null),
    cover_url: z.url().max(500).nullable().default(null),
    note_color: z
      .string()
      .regex(/^(theme|#[0-9a-fA-F]{6})$/, 'สีตัวโน้ตไม่ถูกต้อง')
      .default('theme'),
    disc_color: z
      .string()
      .regex(/^(theme|black|#[0-9a-fA-F]{6})$/, 'สีแผ่นเสียงไม่ถูกต้อง')
      .default('theme'),
    position: z.enum(MUSIC_POSITIONS).default('bottom-left'),
    default_volume: z.number().int().min(0).max(100).default(25),
    loop: z.boolean().default(true),
    shuffle: z.boolean().default(false),
    playlist: musicPlaylist,
    // เพลงช่วงเทศกาล: วันนี้อยู่ในช่วง from–to (ข้ามปีได้ เช่น 12-20 → 01-05) ใช้ playlist นี้แทน
    festive: z
      .array(
        z.object({
          label: z.string().trim().max(40).default(''),
          from: monthDay,
          to: monthDay,
          playlist: musicPlaylist,
        }),
      )
      .max(12)
      .default([]),
  }),
  // ดันสินค้าค้างสต๊อก: แอดมินตั้งที่ /admin/settings/stock_push
  // → ฐานข้อมูลอ่านใน clearance_list() (migrations/20261213000100_clearance.sql) ใช้คิดราคา/แจ้งเตือน
  stock_push: z.object({
    enabled: z.boolean().default(true), // เปิดดันหน้าร้าน (ปิด = แจ้งเตือนหลังบ้านอย่างเดียว)
    min_units: z.number().int().min(1).max(10_000).default(5), // ค้างกี่ชิ้นขึ้นไปถึงนับ
    discount_percent: z.number().int().min(0).max(90).default(10), // ลดอัตโนมัติ (0 = ไม่ลด)
    title: z.string().trim().min(1).max(60).default('ของพร้อมส่ง จัดเต็ม'),
    subtitle: z.string().trim().max(120).default('พร้อมส่งทันที ราคาพิเศษช่วงนี้'),
    badge: z.string().trim().min(1).max(24).default('พร้อมส่งทันที'),
    max_items: z.number().int().min(4).max(24).default(8),
  }),
  // ช่องทางขาย / โหมดหน้าเว็บ: แอดมินตั้งที่ /admin/settings/channels
  // รายชื่อช่องทางอยู่ที่ modules/channels/channel.registry.ts → หน้าเว็บใช้ lib/channels.ts
  channels: z.object({
    home: z.enum(CHANNEL_KEYS).default('shop'), // โหมดที่เป็นหน้าแรก (shop = หน้าแรกแบบเดิม)
    shop: z.boolean().default(true), // ร้านค้า /products
    topup: z.boolean().default(true), // เติมเงิน /topup
    games: z.boolean().default(true), // เติมเกม /games
    fonts: z.boolean().default(false), // ขายฟอนต์ /fonts
    mobile: z.boolean().default(false), // เติมเงินมือถือ /mobile (wePAY mtopup)
    cards: z.boolean().default(false), // บัตรเงินสด/บัตรเกม /cards (wePAY cashcard)
    bills: z.boolean().default(false), // จ่ายบิล /bills (wePAY billpay · ค่าไฟ/เน็ต/มือถือรายเดือน)
    'line-stickers': z.boolean().default(true),
    // แท็บหัวเว็บ / ปุ่มลัดหน้าแรก ที่แอดมินเลือก + เรียงเอง (id ลิงก์จาก varinzxify-client/src/lib/nav-links.ts)
    // ไม่ตั้ง = ค่าเริ่มต้นของหน้าเว็บ · เก็บเป็นข้อความ: เว็บเพิ่มลิงก์ใหม่ได้โดยไม่ต้องแก้ API (ไม่รู้จัก = ข้าม)
    header_tabs: navLinkIds(12).optional(),
    home_chips: navLinkIds(20).optional(),
  }),
  store: z.object({
    name: z.string().min(1).max(60),
    tagline: z.string().max(120),
    logo_path: z.string().nullable(),
    favicon_path: z.string().nullable(),
  }),
  theme: z.object({
    preset: z.string().max(30).default('custom'),
    primary: hex,
    accent: hex.optional(),
    background: hex,
    mode: z.enum(['light', 'dark']),
    radius: z.number().min(0).max(2).default(1.25),
    heading_font: z.enum(THEME_FONTS).default(DEFAULT_HEADING_FONT),
    body_font: z.enum(THEME_FONTS).default(DEFAULT_BODY_FONT),
    // แอนิเมชันโลโก้บนหัวเว็บ → AnimatedLogo (varinzxify-client/src/components/ui/animated-logo.tsx)
    // ร้านเก่าที่ยังไม่มีช่องนี้ได้ค่าเริ่มต้นทั้งหมด
    logo_anim: z
      .object({
        enabled: z.boolean().default(true),
        style: z.enum(LOGO_ANIM_STYLES).default('mask'),
        loop: z.boolean().default(true), // false = เล่นครั้งเดียวแล้วค้างไว้
        speed: z.number().min(0.5).max(2).default(1), // ตัวคูณความเร็ว (2 = เร็วขึ้น 2 เท่า)
        hold: z.number().min(1).max(6).default(2.5), // วินาทีที่ค้างไว้ก่อนซ่อน
        hover: z.boolean().default(true), // ชี้/แตะโลโก้แล้วเล่นใหม่
      })
      .default({
        enabled: true,
        style: 'mask',
        loop: true,
        speed: 1,
        hold: 2.5,
        hover: true,
      }),
  }),
  contact: z.object({
    hours: z.string().max(80).nullable(),
    channels: z
      .array(
        z.object({
          type: z.enum(CONTACT_TYPES),
          label: z.string().trim().min(1).max(40),
          value: z.string().trim().min(1).max(300),
          icon: z.string().max(40).optional(),
          enabled: z.boolean().default(true),
        }),
      )
      .max(20)
      .default([]),
    floating: z.boolean().default(true),
    // ค่ารูปแบบเดิม (ยังอ่านได้)
    line_oa: z.string().max(40).nullish(),
    line_url: url.optional(),
    email: z.email().nullish(),
    facebook: url.optional(),
    instagram: url.optional(),
    tiktok: url.optional(),
  }),
  effects: z.object({
    enabled: z.boolean(),
    allow_customer: z.boolean(),
    manual_effect: z.enum(EFFECTS).nullable().optional(),
    floating: interactionEffect.optional(),
    style: effectStyle.optional(),
    click: interactionEffect.optional(),
    trail: interactionEffect.optional(),
    scope: z.enum(['store', 'home']).optional(),
    schedule: z
      .array(
        z.object({
          effect: z.enum(EFFECTS),
          from: monthDay,
          to: monthDay,
          label: z.string().trim().min(1).max(40),
        }),
      )
      .max(30),
  }),
  payment_info: z.object({
    bank_name: z.string().max(60),
    account_name: z.string().max(80),
    account_no: z.string().max(30),
    promptpay_id: z.string().max(20).optional(),
    promptpay: z.boolean(),
    truemoney: z.boolean(),
    bank_transfer: z.boolean(),
    wallet_gift: z.boolean().optional(),
    wallet_credit: creditRules.optional(),
    // บัญชีรับโอนหลายบัญชี: หน้าชำระเงินแสดงพร้อมไอคอนธนาคาร + ปุ่มคัดลอกเลข
    // และใช้ตรวจบัญชีผู้รับในสลิป (modules/payments/slip-check.ts)
    // ว่าง = ใช้ bank_name / account_name / account_no ด้านบนแบบเดิม
    accounts: z
      .array(
        z
          .object({
            bank: z.enum(BANK_CODES),
            account_name: z.string().trim().min(1, 'กรอกชื่อบัญชี').max(80),
            // เก็บเฉพาะตัวเลข: ลูกค้าคัดลอกไปวางในแอปธนาคารได้ทันที
            account_no: z.string().trim(),
            note: z.string().trim().max(120).default(''),
            enabled: z.boolean().default(true),
          })
          .transform((account) => {
            if (account.bank !== 'truemoney') return account;
            const account_no = account.account_no
              .normalize('NFKC')
              .replace(/[๐-๙]/g, (digit) =>
                String(digit.charCodeAt(0) - 0x0e50),
              )
              .replace(/[\s\p{Pd}]/gu, '');
            return { ...account, account_no };
          })
          .superRefine(({ bank, account_no }, ctx) => {
            const valid =
              bank === 'truemoney'
                ? /^\d+$/.test(account_no)
                : /^\d{6,20}$/.test(account_no);
            if (!valid)
              ctx.addIssue({
                code: 'custom',
                path: ['account_no'],
                message:
                  bank === 'truemoney'
                    ? 'กรอกเบอร์มือถือ เลขบัตรประชาชน หรือชุดตัวเลขสำหรับ TrueMoney'
                    : 'เลขบัญชีต้องเป็นตัวเลข 6–20 หลัก',
              });
          }),
      )
      .max(10)
      .default([]),
    // โน้ตกำกับสลิป (ไม่บังคับ): ว่าง = ไม่แสดงปุ่มคัดลอกโน้ต
    slip_note: z.string().trim().max(200).default(''),
    // ต่อท้ายโน้ตด้วยเลขคำสั่งซื้อ ช่วยจับคู่สลิปกับออเดอร์
    slip_note_order_no: z.boolean().default(true),
  }),
  star_rules: z.object({
    satang_per_star: z.number().int().min(100),
    expire_days: z.number().int().min(1).max(3650),
    review_stars: z.number().int().min(0).max(100),
    referral_stars: z.number().int().min(0).max(1000),
    card_slots: z.number().int().min(1).max(30),
  }),
  features: z.object({
    reviews: z.boolean(),
    rewards: z.boolean(),
    membership: z.boolean(),
    referrals: z.boolean(),
    coupons: z.boolean(),
    flash_sale: z.boolean(),
    wallet: z.boolean().default(true),
    promotions: z.boolean().default(true),
    support: z.boolean().default(true),
    faq: z.boolean().default(true),
    order_lookup: z.boolean().default(true),
    favorites: z.boolean().default(true),
  }),
  maintenance: z.object({
    enabled: z.boolean(),
    message: z.string().trim().max(300).default(''),
    orders_paused: z.boolean().default(false),
    orders_message: z.string().trim().max(300).default(''),
  }),
  product_display: z.object({
    page_size: z.number().int().min(6).max(60),
    home_shelves: z.enum(['separate', 'bestsellers', 'featured', 'combined']).default('separate'),
    show_stock: z.boolean(),
    show_sold: z.boolean(),
    default_sort: z.enum([
      'popular',
      'newest',
      'price_asc',
      'price_desc',
      'rating',
    ]),
  }),
  legal: z.object({
    terms_md: z.string().max(50_000),
    privacy_md: z.string().max(50_000),
  }),
  home_text: z.object({
    hero_title: z.string().max(80),
    hero_subtitle: z.string().max(160),
    // แบบแบนเนอร์หลัก (หน้าแรก) → varinzxify-client components/features/home/hero-carousel.tsx
    // classic = ข้อความ+รูปข้างกัน (แบบเดิม) · carousel = สไลด์กลางเห็นภาพข้างๆ · fullwidth = สไลด์เต็มกว้าง
    hero_style: z.enum(HERO_STYLES).default('fullwidth'),
    hero_autoplay: z.boolean().default(true),
    hero_interval: z.number().int().min(3).max(15).default(5), // วินาทีต่อสไลด์
    hero_caption: z.boolean().default(true), // แสดงหัวข้อ/ปุ่มทับบนรูป (ปิดได้ถ้ารูปมีข้อความในตัว)
  }),
  slip_verify: z.object({
    provider: z.enum(['slipok', 'rdcw', 'none']),
    auto_approve: z.boolean(),
    max_age_minutes: z.number().int().min(10).max(10_080),
  }),
  tax: z.object({
    vat_registered: z.boolean(),
    vat_rate: z.number().min(0).max(20),
    request_days: z.number().int().min(1).max(365),
    prefix: z.string().regex(/^[A-Z]{2,6}$/, 'ใช้ A–Z 2–6 ตัว'),
    seller_name: z.string().max(200),
    seller_tax_id: z.string().max(20),
    seller_branch: z.string().max(60),
    seller_address: z.string().max(500),
    // ยอดเติมเงินขั้นต่ำต่อรายการที่ขอใบกำกับภาษีได้ (สตางค์) เจ้าของกำหนด 1,000 บาท
    // ← approve_tax_request() ในฐานข้อมูล และ modules/invoices/tax.service.ts
    min_topup_satang: z.number().int().min(0).max(100_000_00).default(100_000),
  }),
  // เติมเกมผ่าน wePAY (ไม่แสดงหน้าร้าน) → modules/game-topup/README.md · หลังบ้าน /admin/game-topup
  // รหัสผ่าน wePAY ไม่อยู่ที่นี่ (env หรือ provider_credentials ที่ตั้งใน /admin/game-topup)
  game_topup: z.object({
    enabled: z.boolean().default(false), // เปิดขายจริง (ต้องตั้งการเชื่อมต่อ wePAY ด้วย)
    markup_percent: z.number().min(0).max(100).default(5), // กำไรจากราคาทุน wePAY ตอนนำเข้าเกม
    review_after_minutes: z.number().int().min(5).max(1440).default(30), // รอผลนานเกินนี้ → ส่งให้ทีมงานตรวจ
    low_balance_baht: z.number().int().min(0).max(1_000_000).default(500), // ยอด wePAY ต่ำกว่านี้ → แจ้งเตือน (0 = ปิด) ← game-topup/wepay-balance.ts
  }),
  // รับรหัสยืนยันจากอีเมล (หน้า /code) → modules/mail-codes/README.md · กล่องอีเมลตั้งที่ /admin/mail-codes
  // บริการใหม่: เพิ่มใน mail-code.registry.ts + ช่อง boolean ที่นี่ (ชื่อเดียวกับ key)
  mail_codes: z.object({
    enabled: z.boolean().default(false),
    public_access: z.boolean().default(false), // false = เฉพาะลูกค้าที่ซื้อบัญชีอีเมลนั้น
    window_minutes: z.number().int().min(5).max(60).default(15),
    email_domains: z.string().max(500).default(''), // ใช้ตอนเปิดสาธารณะ: จำกัดโดเมนอีเมล เช่น "varinzxify.com"
    netflix: z.boolean().default(true),
    disney_plus: z.boolean().default(true),
    trueid: z.boolean().default(true),
    chatgpt: z.boolean().default(true),
    hbo_max: z.boolean().default(true),
    prime_video: z.boolean().default(true),
  }),
  // แอปพรีเมียม: จ่ายตรงรายออเดอร์ (สาธารณะ: หน้าสินค้าต้องรู้ว่าเปิดช่องไหน) → modules/premium/README.md
  // ต้องตั้ง OMISE_SECRET_KEY (+ NEXT_PUBLIC_OMISE_PUBLIC_KEY สำหรับบัตร) ก่อนเปิด
  premium: z.object({
    direct_promptpay: z.boolean().default(false),
    direct_card: z.boolean().default(false),
  }),
  // แอปพรีเมียม: แจ้งหมดอายุ + รายงานทางอีเมล (ไม่เปิดเผยหน้าร้าน)
  premium_ops: z.object({
    remind_days: z.number().int().min(1).max(30).default(3), // แจ้งลูกค้าก่อนสิทธิ์หมดกี่วัน
    remind_email: z.boolean().default(true), // ส่งอีเมลด้วย (ปิด = แจ้งในเว็บอย่างเดียว)
    report_enabled: z.boolean().default(false),
    report_emails: z.string().trim().max(500).default(''), // คั่นด้วย ,
    report_frequency: z.enum(['daily', 'weekly']).default('daily'),
  }),
  // แจ้งร้านผ่าน Telegram (ไม่เปิดเผยหน้าร้าน) · Bot token อยู่ใน env TELEGRAM_BOT_TOKEN ฝั่ง API เท่านั้น
  telegram: z.object({
    enabled: z.boolean().default(false),
    chat_id: z
      .string()
      .trim()
      .max(40)
      .regex(
        /^(-?\d{1,20}|@[A-Za-z0-9_]{4,32})?$/,
        'chat id เป็นตัวเลข หรือ @ชื่อช่อง',
      )
      .default(''),
    on_order_paid: z.boolean().default(true),
    on_low_stock: z.boolean().default(true),
    on_claim: z.boolean().default(true),
    on_delivery_failed: z.boolean().default(true),
    on_paid_no_stock: z.boolean().default(true),
    on_report: z.boolean().default(true),
    on_tax_request: z.boolean().default(true), // คำขอใบกำกับภาษี (migration 20261224000000)
    on_topup: z.boolean().default(true), // สลิปรอตรวจ + เงินเข้ากระเป๋า + ทีมงานปรับยอดเงิน (wallet/topup-alerts.ts)
    on_system: z.boolean().default(true), // ระบบล่ม/กลับมาปกติ ส่งตรงจากงาน monitor (admin/system-monitor.ts) + กล่องข้อความผู้ดูแล
    on_storage: z.boolean().default(true), // พื้นที่เว็บใกล้เต็ม ≥ 80% (admin/storage.service.ts · migration 20261225000100)
    on_game_review: z.boolean().default(true), // งานเติมเกม/มือถือ/บัตรรอทีมงานตรวจ (migration 20270103000000)
    on_wepay_balance: z.boolean().default(true), // ยอดเงิน wePAY ต่ำกว่าที่ตั้ง (game-topup/wepay-balance.ts)
    on_nethinat_balance: z.boolean().default(true),
    nethinat_low_balance_baht: z.number().int().min(0).max(1_000_000).default(100), // 0 = ปิดการเตือนเครดิต Nethinat ต่ำ
    on_line_order_paid: z.boolean().default(true),
    on_line_order_failed: z.boolean().default(true),
    // ฟีดออเดอร์/ทีมงาน (migration 20270107000000_telegram_alert_feed.sql)
    on_order_game: z.boolean().default(true), // เติมเกม · เติมเงินมือถือ · บัตรเงินสด/บัตรเกม
    on_order_font: z.boolean().default(true), // ซื้อฟอนต์
    on_preorder: z.boolean().default(true), // พรีออเดอร์ใหม่ + ส่งของแล้ว
    on_order_issue: z.boolean().default(true), // จ่ายแล้วแต่ล้มเหลว / คืนเงิน / ยกเลิก
    on_staff_login: z.boolean().default(true), // แอดมิน/พนักงานเข้าสู่ระบบ
    on_site_change: z.boolean().default(true), // ทีมงานแก้สินค้า ค่าตั้ง สิทธิ์ (จาก audit_logs)
    on_deploy: z.boolean().default(true), // อัปเดตเวอร์ชันระบบ (admin/system-monitor.ts)
  }),
  // ลบสลิป/ประวัติเก่าอัตโนมัติ (งาน cron cleanup ← admin/retention.service.ts · migration 20261225000200)
  //   ขั้นต่ำกันตั้งพลาด: สลิป 30 วัน · ประวัติทีมงาน 90 วัน · บันทึกอื่น 7 วัน (ฐานข้อมูลบังคับขั้นต่ำซ้ำอีกชั้น)
  retention: z.object({
    enabled: z.boolean().default(true),
    slip_days: z.number().int().min(30).max(3650).default(180), // ลบไฟล์รูปสลิปที่ตรวจแล้ว (ข้อมูลการชำระเงินยังอยู่)
    audit_days: z.number().int().min(90).max(3650).default(365), // ประวัติการดำเนินการของทีมงาน
    log_days: z.number().int().min(7).max(3650).default(90), // คิวงานที่เสร็จ แจ้งเตือนที่อ่านแล้ว ประวัติค้นรหัส ประวัติดึงราคา
  }),
} as const;

export const sectionsUpdate = z
  .array(
    z.object({
      key: z.enum(HOME_SECTIONS),
      enabled: z.boolean(),
      sort: z.number().int().min(1).max(99),
    }),
  )
  .length(HOME_SECTIONS.length)
  .refine(
    (rows) => new Set(rows.map((r) => r.key)).size === rows.length,
    'มี Section ซ้ำ',
  );
