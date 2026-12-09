-- ข้อมูลตั้งต้น: บทบาท/สิทธิ์ (จำเป็น) + ข้อมูลตัวอย่างสำหรับ local dev
-- ราคาและข้อความเป็นค่าสมมติ — ขายเฉพาะแพ็กเกจ/สิทธิ์ที่ร้านได้รับอนุญาตให้จำหน่าย

insert into public.roles (code, name, rank) values
  ('super_admin', 'Super Admin', 1), ('admin', 'Admin', 2), ('staff', 'Staff', 3), ('customer', 'Customer', 4);

insert into public.permissions (code, description) values
  ('products.manage', 'สินค้า หมวดหมู่ แพ็กเกจ'),
  ('inventory.manage', 'สต๊อกและนำเข้าข้อมูล'),
  ('orders.manage', 'คำสั่งซื้อและการส่งมอบ'),
  ('payments.manage', 'ชำระเงิน ตรวจสลิป คืนเงิน'),
  ('customers.read', 'ดูข้อมูลสมาชิก'),
  ('customers.manage', 'จัดการสมาชิก: แก้ข้อมูล รหัสผ่าน ระงับบัญชี ยอดเงิน'),
  ('memberships.manage', 'สมาชิก VIP'),
  ('rewards.manage', 'กติกาดาวและของรางวัล'),
  ('reviews.moderate', 'ตรวจรีวิว'),
  ('coupons.manage', 'คูปอง'),
  ('promotions.manage', 'โปรโมชั่นและแนะนำเพื่อน'),
  ('support.manage', 'แจ้งปัญหาและเคลม'),
  ('content.manage', 'แบนเนอร์ ประกาศ เนื้อหา Section หน้าแรก'),
  ('notifications.manage', 'ส่งการแจ้งเตือน'),
  ('reports.read', 'รายงานยอดขาย'),
  ('reports.financial', 'รายงานต้นทุนและกำไร'),
  ('staff.manage', 'พนักงานและสิทธิ์'),
  ('audit.read', 'ประวัติการดำเนินการ'),
  ('settings.manage', 'ตั้งค่าหน้าร้านและระบบ');

insert into public.role_permissions (role_code, permission_code)
select 'super_admin', code from public.permissions;
insert into public.role_permissions (role_code, permission_code)
select 'admin', code from public.permissions where code not in ('staff.manage', 'audit.read');
insert into public.role_permissions (role_code, permission_code) values
  ('staff', 'orders.manage'), ('staff', 'inventory.manage'), ('staff', 'support.manage'),
  ('staff', 'reviews.moderate'), ('staff', 'customers.read'), ('staff', 'reports.read');

insert into public.store_settings (key, value, is_public) values
  ('store', '{"name": "varinzxify", "tagline": "แอปพรีเมียมครบ จบในร้านเดียว", "logo_path": null, "favicon_path": null}', true),
  ('theme', '{"primary": "#b83e78", "background": "#fffbfc", "mode": "light"}', true),
  ('contact', '{"line_oa": "[@ไลน์ร้าน]", "line_url": null, "email": "support@example.com", "facebook": null, "instagram": null, "tiktok": null, "hours": "ทุกวัน 09:00–24:00"}', true),
  ('payment_info', '{"bank_name": "[ธนาคาร]", "account_name": "[ชื่อบัญชี]", "account_no": "[เลขบัญชี]", "promptpay_id": "[เบอร์/เลขพร้อมเพย์]", "promptpay": true, "truemoney": true, "bank_transfer": true}', true),
  ('slip_verify', '{"provider": "slipok", "auto_approve": true, "max_age_minutes": 1440}', false),
  ('star_rules', '{"satang_per_star": 1000, "expire_days": 365, "review_stars": 2, "referral_stars": 10, "card_slots": 10}', true),
  ('features', '{"reviews": true, "rewards": true, "membership": true, "referrals": true, "coupons": true, "flash_sale": true, "wallet": true, "promotions": true, "support": true, "faq": true, "order_lookup": true, "favorites": true}', true),
  ('product_display', '{"page_size": 24, "show_stock": true, "show_sold": true, "default_sort": "popular"}', true),
  ('legal', '{"terms_md": "[ใส่เงื่อนไขการใช้บริการ]", "privacy_md": "[ใส่นโยบายความเป็นส่วนตัว]"}', true),
  ('tax', '{"vat_registered": true, "vat_rate": 7, "request_days": 30, "prefix": "INV", "seller_name": "[ชื่อบริษัท/ร้าน]", "seller_tax_id": "[เลขประจำตัวผู้เสียภาษี 13 หลัก]", "seller_branch": "สำนักงานใหญ่", "seller_address": "[ที่อยู่ตามภ.พ.20]"}', false),
  ('home_text', '{"hero_title": "แอปพรีเมียมครบ จบในร้านเดียว", "hero_subtitle": "ราคาน่ารัก ส่งไว มีประกันทุกแพ็กเกจ"}', true);

insert into public.site_sections (key, enabled, sort) values
  ('header', true, 1), ('announcement', true, 2), ('hero', true, 3), ('promo_banner', true, 4),
  ('quick_actions', true, 5), ('popular_categories', true, 6), ('featured', true, 7), ('best_sellers', true, 8),
  ('new_arrivals', true, 9), ('special_offers', true, 10), ('vip_membership', true, 11), ('star_rewards', true, 12),
  ('reviews', true, 13), ('faq', true, 14), ('contact_footer', true, 15), ('mobile_nav', true, 16);

insert into public.membership_plans (code, name, price_satang, duration_days, discount_percent, star_multiplier, perks, sort) values
  ('regular', 'สมาชิกทั่วไป', 0, null, 0, 1.0, array['สะสมดาวทุกการสั่งซื้อ'], 1),
  ('vip_monthly', 'VIP รายเดือน', 9900, 30, 5, 1.5, array['ส่วนลด 5% ทุกออเดอร์', 'ดาว x1.5', 'คูปองพิเศษรายเดือน'], 2),
  ('vip_yearly', 'VIP รายปี', 99000, 365, 8, 2.0, array['ส่วนลด 8% ทุกออเดอร์', 'ดาว x2', 'คูปองพิเศษ', 'เคลมด่วน'], 3);

insert into public.categories (slug, name, kind, icon, sort) values
  ('movies-series', 'Movies & Series', 'app', 'clapperboard', 1),
  ('streaming', 'Streaming', 'app', 'tv', 2),
  ('music', 'Music', 'app', 'music', 3),
  ('ai-tools', 'AI Tools', 'app', 'sparkles', 4),
  ('design-tools', 'Design Tools', 'app', 'palette', 5),
  ('productivity', 'Productivity', 'app', 'briefcase', 6),
  ('education', 'Education', 'app', 'graduation-cap', 7),
  ('other-apps', 'Other Applications', 'app', 'layout-grid', 8),
  ('games', 'เติมเกม', 'game', 'gamepad-2', 9);

insert into public.products (category_id, slug, name, short_description, kind, requires_uid, status, is_featured, sort, api_enabled)
select c.id, p.slug, p.name, p.short, p.kind::public.product_kind, p.uid, 'active', p.featured, p.sort, p.kind = 'game'
from (values
  ('movies-series', 'netflix', 'Netflix', 'หารจอ · 7–30 วัน', 'app', false, true, 1),
  ('streaming', 'iqiyi', 'iQIYI GOLD', 'ซีรีส์เอเชียครบ', 'app', false, true, 2),
  ('music', 'spotify', 'Spotify Premium', 'ฟังเพลงไม่มีโฆษณา', 'app', false, false, 3),
  ('design-tools', 'canva-pro', 'Canva Pro', 'เทมเพลตพรีเมียม', 'app', false, true, 4),
  ('ai-tools', 'ai-assistant', 'AI Assistant Pro', 'แพ็กเกจผู้ช่วย AI', 'app', false, false, 5),
  ('games', 'free-fire', 'Free Fire', 'เพชร · ส่งทันที', 'game', true, false, 6)
) as p(cat, slug, name, short, kind, uid, featured, sort)
join public.categories c on c.slug = p.cat;

insert into public.product_variants (product_id, code, name, account_type, duration_days, original_price_satang, sale_price_satang,
  cost_price_satang, delivery_mode, stock_counter, devices, warranty, warranty_days, sort)
select pr.id, v.code, v.name, v.acct, v.days, v.orig, v.sale, v.cost, v.mode::public.delivery_mode, v.stock, v.devices, v.warranty, v.wdays, v.sort
from (values
  ('netflix', 'screen_7d', 'จอนอก 7 วัน', 'บัญชีร้าน (หารจอ)', 7, null::bigint, 4900::bigint, 3000::bigint, 'manual', 20, array['มือถือ','ทีวี'], 'รับเคลมตลอดอายุ', 7, 1),
  ('netflix', 'share5_30d', 'หาร 5 จอ 30 วัน', 'บัญชีร้าน (หารจอ)', 30, 15900, 12900, 9000, 'manual', 20, array['มือถือ','แท็บเล็ต','คอม','ทีวี'], 'ประกัน 30 วัน', 30, 2),
  ('iqiyi', 'gold_30d', 'GOLD 30 วัน', 'บัญชีร้าน', 30, null, 5900, 3500, 'inventory', null, array['มือถือ','คอม'], 'ประกัน 30 วัน', 30, 1),
  ('spotify', 'individual_30d', 'Individual 30 วัน', 'บัญชีลูกค้า (ทำให้)', 30, 13900, 9900, 6000, 'manual', 15, array['ทุกอุปกรณ์'], 'ประกัน 30 วัน', 30, 1),
  ('canva-pro', 'pro_30d', 'Pro 30 วัน', 'เชิญเข้าทีม', 30, null, 7900, 4000, 'manual', null, array['ทุกอุปกรณ์'], 'ประกัน 30 วัน', 30, 1),
  ('ai-assistant', 'pro_30d', 'Pro 30 วัน', 'บัญชีลูกค้า (ทำให้)', 30, 79000, 59000, 45000, 'manual', 5, array['ทุกอุปกรณ์'], 'ประกัน 30 วัน', 30, 1),
  ('free-fire', 'diamond_100', '100 เพชร', null, null, null, 3500, 3000, 'provider', null, array[]::text[], null, null, 1),
  ('free-fire', 'diamond_310', '310 เพชร', null, null, null, 10000, 9000, 'provider', null, array[]::text[], null, null, 2)
) as v(product, code, name, acct, days, orig, sale, cost, mode, stock, devices, warranty, wdays, sort)
join public.products pr on pr.slug = v.product;

insert into public.announcements (message) values ('เปิดให้บริการ 24 ชม. · ส่งอัตโนมัติภายในไม่กี่นาที');
insert into public.banners (placement, title, subtitle, sort) values
  ('hero', 'แอปพรีเมียมครบ จบในร้านเดียว', 'ราคาน่ารัก ส่งไว มีประกันทุกแพ็กเกจ', 1),
  ('promo', 'VIP ลดเพิ่มทุกออเดอร์', 'สมัครวันนี้รับดาว x2', 1);
insert into public.promotions (slug, kind, title, description, discount_percent, starts_at, ends_at) values
  ('flash-sale', 'flash_sale', 'Flash Sale สุดสัปดาห์', 'ลดเฉพาะแพ็กเกจที่ร่วมรายการ', 15, now(), now() + interval '3 days');
insert into public.faqs (question, answer, sort) values
  ('ซื้อแล้วได้รับสินค้าเมื่อไร', 'ระบบส่งอัตโนมัติหลังชำระเงินสำเร็จ ส่วนใหญ่ภายในไม่กี่นาที ดูได้ที่หน้าตรวจสอบคำสั่งซื้อ', 1),
  ('ถ้าใช้งานไม่ได้ต้องทำอย่างไร', 'แจ้งเคลมที่หน้าแจ้งเคลมสินค้าพร้อมเลขคำสั่งซื้อ ทีมงานดำเนินการตามเงื่อนไขประกันของแพ็กเกจ', 2),
  ('ชำระเงินได้ช่องทางไหนบ้าง', 'PromptPay, TrueMoney Wallet และโอนผ่านธนาคาร (แนบสลิป)', 3),
  ('ดาวสะสมใช้ทำอะไรได้', 'แลกคูปอง ส่วนลด หรือแพ็กเกจฟรีได้ที่หน้าแลกของรางวัล ดาวมีอายุตามกติกาของร้าน', 4);
insert into public.rewards (name, description, stars_cost, reward_type, stock) values
  ('ส่วนลด 20 บาท', 'คูปองใช้ได้กับทุกสินค้า', 10, 'discount', null),
  ('ต่ออายุฟรี 7 วัน', 'สำหรับแพ็กเกจที่ร่วมรายการ', 30, 'free_package', 100);
