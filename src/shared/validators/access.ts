/**
 * Access-control vocabulary and storefront constants shared by web (menus, page guards) and api (enforcement).
 * The API is the only place permissions are actually enforced; web uses these only to decide what to show.
 */

export type Permission =
  | 'products.manage'
  | 'inventory.manage'
  | 'orders.manage'
  | 'payments.manage'
  | 'wallet.manage'
  | 'customers.read'
  | 'customers.manage'
  | 'memberships.manage'
  | 'rewards.manage'
  | 'reviews.moderate'
  | 'coupons.manage'
  | 'promotions.manage'
  | 'support.manage'
  | 'content.manage'
  | 'notifications.manage'
  | 'reports.read'
  | 'reports.financial'
  | 'staff.manage'
  | 'audit.read'
  | 'settings.manage';

export type RoleCode = 'super_admin' | 'admin' | 'secretary' | 'staff' | 'customer' | 'reseller';

/** The signed-in user as the API reports it at GET /api/v1/me */
export interface MeView {
  ownerInvitePending?: boolean;
  userId: string;
  email: string | null;
  roles: RoleCode[];
  permissions: Permission[];
  /** Super admin who has not passed 2FA in this session: back-office permissions are withheld until they do (other roles never need 2FA) */
  mfaRequired: boolean;
}

/** Store setting keys editable in the back office */
export const SETTING_KEYS = [
  'store',
  'auth_providers',
  'theme',
  'contact',
  'payment_info',
  'star_rules',
  'features',
  'product_display',
  'legal',
  'home_text',
  'home_design',
  'effects',
  'ui',
  'stock_push',
  'channels',
  'maintenance',
  'slip_verify',
  'tax',
  'game_topup',
  'mail_codes',
  'premium',
  'premium_ops',
  'telegram',
  'retention',
  'music',
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export function isSettingKey(key: string): key is SettingKey {
  return (SETTING_KEYS as readonly string[]).includes(key);
}

/** สิทธิ์ที่ใช้แก้แต่ละคีย์: กติกาดาวให้ผู้ดูแลรางวัล, เนื้อหาให้ผู้ดูแล CMS, ที่เหลือต้องมีสิทธิ์ตั้งค่าร้าน */
export function settingPermission(key: string): Permission {
  if (key === 'star_rules') return 'rewards.manage';
  if (key === 'legal' || key === 'home_text' || key === 'home_design') return 'content.manage';
  return 'settings.manage';
}

export const HOME_SECTIONS = [
  'header',
  'announcement',
  'hero',
  'promo_banner',
  'quick_actions',
  'popular_categories',
  'featured',
  'best_sellers',
  'new_arrivals',
  'special_offers',
  'vip_membership',
  'star_rewards',
  'reviews',
  'faq',
  'contact_footer',
  'mobile_nav',
  'live_ticker',
  'shop_stats',
  'activity_timeline',
  'clearance',
] as const;
export type HomeSectionKey = (typeof HOME_SECTIONS)[number];
