import type { HomeSectionKey, SiteSection } from '../../../database';
import type { HomeDesign } from '../../../shared/validators/home-design';
import type { ThemeFont } from '../../../shared/validators/theme-fonts';
import type { ChannelKey } from '../../channels/channel.registry';
import type {
  BANK_CODES,
  BUTTON_EFFECTS,
  CHECK_EFFECTS,
  CONTACT_TYPES,
  EFFECTS,
  EffectsSettings,
  HERO_STYLES,
  LOGO_ANIM_STYLES,
  MOTION_LEVELS,
  MUSIC_PAGES,
  MUSIC_POSITIONS,
  MUSIC_SOURCES,
  MENU_ICONS,
  MENU_MOTIONS,
  TAB_BARS,
  TOAST_POSITIONS,
} from '../dtos/settings.dto';

export type ToastPosition = (typeof TOAST_POSITIONS)[number];
export type MotionLevel = (typeof MOTION_LEVELS)[number];
export type HeroStyle = (typeof HERO_STYLES)[number];
export type LogoAnimStyle = (typeof LOGO_ANIM_STYLES)[number];

/** แอนิเมชันโลโก้บนหัวเว็บ (ดู settingSchemas.theme.logo_anim) */
export interface LogoAnimSettings {
  enabled: boolean;
  style: LogoAnimStyle;
  loop: boolean;
  /** ตัวคูณความเร็ว 0.5–2 */
  speed: number;
  /** วินาทีที่ค้างไว้ 1–6 */
  hold: number;
  hover: boolean;
}

/** หน้าตา & การเคลื่อนไหว (ดู settingSchemas.ui) */
export interface UiSettings {
  loader: string;
  toast_position: ToastPosition;
  toast_duration: number;
  motion: MotionLevel;
  button_effect: (typeof BUTTON_EFFECTS)[number];
  check_effect: (typeof CHECK_EFFECTS)[number];
  menu_icon: (typeof MENU_ICONS)[number];
  menu_motion: (typeof MENU_MOTIONS)[number];
  route_progress: boolean;
  overlay_blur: boolean;
  /** แสดงปุ่มลอยบนจอคอม / มือถือ-แท็บเล็ต · ลูกค้ากดซ่อนได้ไหม */
  floating_desktop: boolean;
  floating_mobile: boolean;
  floating_hide: boolean;
  /** หน้าตาแถบเมนูล่างมือถือ (classic / matte / glass) */
  tab_bar: (typeof TAB_BARS)[number];
}

/** เพลงหนึ่งเพลง: รหัสวิดีโอ YouTube + ชื่อที่แสดง */
export interface MusicTrack {
  video_id: string;
  title: string;
}

/** กล่องเพลงประจำร้าน (ดู settingSchemas.music) → หน้าเว็บ components/music/ */
export interface MusicSettings {
  enabled: boolean;
  /** file = ลิงก์ไฟล์เสียง · melody = เมโลดี้ในตัว (ทั้งคู่ใช้ปุ่มเครื่องดนตรี) · youtube = รายการ YouTube */
  source: (typeof MUSIC_SOURCES)[number];
  /** ลิงก์ไฟล์เสียง https (MP3/OGG) */
  audio_url: string | null;
  audio_title: string;
  /** gramophone | record | piano | violin | radio | musicbox | clef (เว็บไม่รู้จัก → gramophone) */
  instrument: string;
  floating_notes: boolean;
  /** theme หรือ #RRGGBB */
  tint: string;
  pages: (typeof MUSIC_PAGES)[number];
  /** ทำนองเมโลดี้ในตัว: auto = ตามเครื่องดนตรี (เว็บไม่รู้จัก → auto) */
  melody: string;
  /** แบบแผงเพลง: minimal | polaroid | pocket | sleeve | wave (เว็บไม่รู้จัก → minimal) */
  panel: string;
  /** แบบกล่องเพลง: vinyl | pill | note | card (เว็บไม่รู้จัก → vinyl) */
  style: string;
  autoplay: boolean;
  cover_path: string | null;
  cover_url: string | null;
  /** theme หรือ #RRGGBB */
  note_color: string;
  /** theme | black | #RRGGBB */
  disc_color: string;
  position: (typeof MUSIC_POSITIONS)[number];
  default_volume: number;
  loop: boolean;
  shuffle: boolean;
  playlist: MusicTrack[];
  festive: {
    label: string;
    from: string;
    to: string;
    playlist: MusicTrack[];
  }[];
}

/** ช่องทางขาย / โหมดหน้าเว็บ (ดู settingSchemas.channels และ modules/channels/channel.registry.ts) */
export type ChannelSettings = { home: ChannelKey } & Partial<
  Record<ChannelKey, boolean>
> & {
    /** แท็บหัวเว็บที่แอดมินเลือก (id จาก varinzxify-client/src/lib/nav-links.ts) · ไม่ตั้ง = ค่าเริ่มต้น */
    header_tabs?: string[];
    /** ปุ่มลัดใต้แบนเนอร์หน้าแรกร้านแน่น · ไม่ตั้ง = ค่าเริ่มต้น */
    home_chips?: string[];
  };

/** ดันสินค้าค้างสต๊อก (ดู settingSchemas.stock_push) */
export interface StockPushSettings {
  enabled: boolean;
  min_units: number;
  discount_percent: number;
  title: string;
  subtitle: string;
  badge: string;
  max_items: number;
}

export type ContactType = (typeof CONTACT_TYPES)[number];
export type BankCode = (typeof BANK_CODES)[number];

/** บัญชีรับโอนหนึ่งบัญชี (ดู settingSchemas.payment_info.accounts) */
export interface PaymentAccount {
  bank: BankCode;
  account_name: string;
  account_no: string;
  note: string;
  enabled: boolean;
}
export type EffectKey = (typeof EFFECTS)[number];
export interface ContactChannel {
  type: ContactType;
  label: string;
  value: string;
  icon?: string;
  enabled: boolean;
}

export interface StoreSettings {
  home_design?: HomeDesign;
  /** OAuth providers shown on login and registration pages */
  auth_providers?: {
    google: boolean;
    discord: boolean;
    facebook: boolean;
  };
  store: {
    name: string;
    tagline: string;
    logo_path: string | null;
    favicon_path: string | null;
  };
  theme: {
    preset?: string;
    primary: string;
    accent?: string;
    background: string;
    mode: 'light' | 'dark';
    radius?: number;
    heading_font?: ThemeFont;
    body_font?: ThemeFont;
    /** ไม่มี = ใช้ค่าเริ่มต้น (ร้านเก่า) */
    logo_anim?: LogoAnimSettings;
  };
  contact: {
    hours: string | null;
    channels?: ContactChannel[];
    floating?: boolean;
    line_oa?: string | null;
    line_url?: string | null;
    email?: string | null;
    facebook?: string | null;
    instagram?: string | null;
    tiktok?: string | null;
  };
  effects?: EffectsSettings;
  ui?: UiSettings;
  stock_push?: StockPushSettings;
  // ร้านเก่าที่ยังไม่มีแถว music → undefined (ไม่แสดงกล่องเพลง)
  music?: MusicSettings;
  // ร้านเก่าที่ยังไม่มีแถว channels → undefined (ใช้ defaultOn ในทะเบียนช่องทาง)
  channels?: ChannelSettings;
  payment_info: {
    bank_name: string;
    account_name: string;
    account_no: string;
    promptpay_id?: string;
    promptpay: boolean;
    truemoney: boolean;
    bank_transfer: boolean;
    wallet_gift?: boolean;
    wallet_credit?: import('../../wallet/credit-rules').CreditRules;
    // ช่องใหม่: ข้อมูลเก่าที่บันทึกก่อนมีช่องนี้จะไม่มีค่า → หน้าเว็บต้องรองรับ undefined
    accounts?: PaymentAccount[];
    slip_note?: string;
    slip_note_order_no?: boolean;
  };
  star_rules: {
    satang_per_star: number;
    expire_days: number;
    review_stars: number;
    referral_stars: number;
    card_slots: number;
  };
  features: {
    reviews: boolean;
    rewards: boolean;
    membership: boolean;
    referrals: boolean;
    coupons: boolean;
    flash_sale: boolean;
    wallet?: boolean;
    promotions?: boolean;
    support?: boolean;
    faq?: boolean;
    order_lookup?: boolean;
    favorites?: boolean;
  };
  maintenance?: {
    enabled: boolean;
    message: string;
    orders_paused: boolean;
    orders_message: string;
  };
  product_display: {
    page_size: number;
    home_shelves?: 'separate' | 'bestsellers' | 'featured' | 'combined';
    show_stock: boolean;
    show_sold: boolean;
    default_sort: string;
  };
  legal: { terms_md: string; privacy_md: string };
  /** ข้อความ + แบบแบนเนอร์หลักหน้าแรก (แถวเก่าอาจยังไม่มีช่อง hero_* → หน้าเว็บใช้ค่าเริ่มต้น) */
  home_text: {
    hero_title: string;
    hero_subtitle: string;
    hero_style?: HeroStyle;
    hero_autoplay?: boolean;
    hero_interval?: number;
    hero_caption?: boolean;
  };
  /** รับรหัสยืนยันจากอีเมล → modules/mail-codes (แถวเก่าอาจยังไม่มี) */
  mail_codes?: {
    enabled: boolean;
    public_access: boolean;
    window_minutes: number;
    email_domains: string;
  } & Record<string, boolean | number | string>;
  /** แอปพรีเมียม: จ่ายตรง QR/บัตร (แถวเก่าอาจยังไม่มี) → modules/premium */
  premium?: { direct_promptpay: boolean; direct_card: boolean };
}

/** ค่าที่ไม่เปิดเผยหน้าร้าน (แก้ได้เฉพาะหลังบ้าน) */
export interface PrivateSettings {
  slip_verify: {
    provider: 'slipok' | 'rdcw' | 'none';
    auto_approve: boolean;
    max_age_minutes: number;
  };
  tax: {
    vat_registered: boolean;
    vat_rate: number;
    request_days: number;
    prefix: string;
    seller_name: string;
    seller_tax_id: string;
    seller_branch: string;
    seller_address: string;
    /** ยอดเติมขั้นต่ำต่อรายการที่ขอใบกำกับได้ (ไม่มี = 100000 สตางค์) */
    min_topup_satang?: number;
  };
  /** เติมเกมผ่าน wePAY → modules/game-topup */
  game_topup: {
    enabled: boolean;
    markup_percent: number;
    review_after_minutes: number;
    low_balance_baht: number;
  };
  /** แอปพรีเมียม: แจ้งหมดอายุ + รายงานทางอีเมล → modules/premium/premium.ops.ts */
  premium_ops: {
    remind_days: number;
    remind_email: boolean;
    report_enabled: boolean;
    report_emails: string;
    report_frequency: 'daily' | 'weekly';
  };
  /** แจ้งร้านผ่าน Telegram (token ใน env) → shared/notify/telegram.ts */
  telegram: {
    enabled: boolean;
    chat_id: string;
    on_order_paid: boolean;
    on_low_stock: boolean;
    on_claim: boolean;
    on_delivery_failed: boolean;
    on_paid_no_stock: boolean;
    on_report: boolean;
    on_tax_request: boolean;
    on_topup: boolean;
    on_storage: boolean;
    on_game_review: boolean;
    on_wepay_balance: boolean;
    on_nethinat_balance: boolean;
    nethinat_low_balance_baht: number;
    on_line_order_paid: boolean;
    on_line_order_failed: boolean;
    on_system: boolean;
    on_order_game: boolean;
    on_order_font: boolean;
    on_preorder: boolean;
    on_order_issue: boolean;
    on_staff_login: boolean;
    on_site_change: boolean;
    on_deploy: boolean;
  };
  /** ลบสลิป/ประวัติเก่าอัตโนมัติ → modules/admin/retention.service.ts */
  retention: {
    enabled: boolean;
    slip_days: number;
    audit_days: number;
    log_days: number;
  };
}

export type SettingKey = keyof StoreSettings | keyof PrivateSettings;
export type { HomeSectionKey, SiteSection };

export type FeatureKey = keyof StoreSettings['features'];
