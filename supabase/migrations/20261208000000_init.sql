-- =====================================================================
-- varinzxify — initial schema (ตามสเปกข้อ 17)
-- เงินเป็น bigint หน่วยสตางค์ · ทุกตารางเปิด RLS · RBAC ผ่าน roles/permissions
-- งานเงิน/สต๊อก/ดาว ทำผ่านฟังก์ชัน transaction เดียว เรียกได้เฉพาะ service role
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- enums
-- ---------------------------------------------------------------------
create type public.product_kind as enum ('app', 'game');
create type public.product_status as enum ('draft', 'active', 'out_of_stock', 'archived');
create type public.delivery_mode as enum ('inventory', 'manual', 'provider');
create type public.inventory_status as enum ('available', 'reserved', 'delivered', 'void');
create type public.order_status as enum ('pending', 'paid', 'processing', 'delivered', 'failed', 'expired', 'cancelled', 'refunded');
create type public.order_kind as enum ('purchase', 'membership');
create type public.order_channel as enum ('web', 'api');
create type public.payment_method as enum ('promptpay', 'truemoney', 'bank_transfer', 'merchant_credit');
create type public.payment_status as enum ('pending', 'successful', 'failed', 'expired', 'refunded');
create type public.slip_status as enum ('pending', 'approved', 'rejected');
create type public.subscription_status as enum ('active', 'expired', 'cancelled');
create type public.ticket_status as enum ('open', 'in_progress', 'waiting_customer', 'resolved', 'closed');
create type public.claim_status as enum ('submitted', 'reviewing', 'approved', 'replaced', 'refunded', 'rejected');
create type public.review_status as enum ('pending', 'published', 'rejected');
create type public.promotion_kind as enum ('general', 'flash_sale', 'bundle');
create type public.api_key_mode as enum ('test', 'live');
create type public.home_section as enum (
  'header', 'announcement', 'hero', 'promo_banner', 'quick_actions', 'popular_categories',
  'featured', 'best_sellers', 'new_arrivals', 'special_offers', 'vip_membership',
  'star_rewards', 'reviews', 'faq', 'contact_footer', 'mobile_nav'
);

-- ---------------------------------------------------------------------
-- members & RBAC
-- ---------------------------------------------------------------------
create sequence public.customer_code_seq start 1;

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  customer_code text not null unique default ('VZX-' || lpad(nextval('public.customer_code_seq')::text, 7, '0')),
  display_name text,
  phone text,
  avatar_path text,
  stars integer not null default 0 check (stars >= 0),
  referral_code text not null unique default upper(substr(md5(gen_random_uuid()::text), 1, 8)),
  marketing_consent boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.roles (
  code text primary key check (code in ('super_admin', 'admin', 'staff', 'customer')),
  name text not null,
  rank smallint not null unique
);

create table public.permissions (
  code text primary key,
  description text not null
);

create table public.role_permissions (
  role_code text not null references public.roles (code) on delete cascade,
  permission_code text not null references public.permissions (code) on delete cascade,
  primary key (role_code, permission_code)
);

create table public.user_roles (
  user_id uuid not null references public.profiles (id) on delete cascade,
  role_code text not null references public.roles (code),
  granted_by uuid references public.profiles (id),
  granted_at timestamptz not null default now(),
  primary key (user_id, role_code)
);

create function public.has_permission(p_code text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.user_roles ur
    join public.role_permissions rp on rp.role_code = ur.role_code
    where ur.user_id = (select auth.uid()) and rp.permission_code = p_code
  );
$$;

create function public.is_staff() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.user_roles where user_id = (select auth.uid()) and role_code <> 'customer');
$$;

create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'full_name', split_part(new.email, '@', 1)));
  insert into public.user_roles (user_id, role_code) values (new.id, 'customer');
  -- สมัครผ่านลิงก์แนะนำเพื่อน: ผูกผู้แนะนำ (ให้ดาวเมื่อชำระคำสั่งซื้อแรก)
  insert into public.referrals (referrer_id, referee_id)
  select p.id, new.id from public.profiles p
   where p.referral_code = upper(new.raw_user_meta_data ->> 'referral_code') and p.id <> new.id;
  return new;
end;
$$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------
-- catalog
-- ---------------------------------------------------------------------
create table public.categories (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  kind public.product_kind not null default 'app',
  icon text,
  sort integer not null default 0,
  active boolean not null default true
);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  category_id uuid not null references public.categories (id),
  slug text not null unique,
  name text not null,
  short_description text,
  description text,
  kind public.product_kind not null default 'app',
  requires_uid boolean not null default false,
  status public.product_status not null default 'draft',
  is_featured boolean not null default false,
  rating_avg numeric(2, 1) not null default 0,
  rating_count integer not null default 0,
  sold_count integer not null default 0,
  api_enabled boolean not null default false,
  sort integer not null default 0,
  search tsvector generated always as (to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(short_description, ''))) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index products_status_sort_idx on public.products (status, sort);
create index products_category_idx on public.products (category_id, status);
create index products_search_idx on public.products using gin (search);
create index products_created_idx on public.products (created_at desc);
create index products_sold_idx on public.products (sold_count desc);

create table public.product_images (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  storage_path text not null,
  alt text,
  width integer,
  height integer,
  sort integer not null default 0
);
create index product_images_product_idx on public.product_images (product_id, sort);

create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  code text not null,
  name text not null,
  account_type text,
  duration_days integer check (duration_days is null or duration_days > 0),
  original_price_satang bigint check (original_price_satang is null or original_price_satang > 0),
  sale_price_satang bigint not null check (sale_price_satang > 0),
  cost_price_satang bigint check (cost_price_satang is null or cost_price_satang >= 0),
  delivery_mode public.delivery_mode not null default 'inventory',
  -- ใช้กับ delivery_mode = manual/provider; โหมด inventory นับจากตาราง inventory
  stock_counter integer check (stock_counter is null or stock_counter >= 0),
  low_stock_threshold integer not null default 3,
  devices text[] not null default '{}',
  warranty text,
  warranty_days integer,
  renewable boolean not null default true,
  active boolean not null default true,
  sort integer not null default 0,
  unique (product_id, code)
);
create index product_variants_product_idx on public.product_variants (product_id, sort);

create table public.product_addons (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  name text not null,
  price_satang bigint not null check (price_satang >= 0),
  active boolean not null default true
);

-- ---------------------------------------------------------------------
-- inventory (ข้อมูลส่งมอบเข้ารหัสฝั่งแอปด้วย AES-256-GCM ก่อนบันทึก)
-- ---------------------------------------------------------------------
create table public.inventory (
  id uuid primary key default gen_random_uuid(),
  variant_id uuid not null references public.product_variants (id) on delete restrict,
  secret_ciphertext text not null,
  status public.inventory_status not null default 'available',
  reserved_order_id uuid,
  reserved_until timestamptz,
  delivered_order_item_id uuid,
  delivered_at timestamptz,
  account_expires_at timestamptz,
  batch_label text,
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index inventory_pick_idx on public.inventory (variant_id, created_at) where status = 'available';
create index inventory_reserved_idx on public.inventory (reserved_until) where status = 'reserved';

-- ---------------------------------------------------------------------
-- carts (เก็บฝั่งเซิร์ฟเวอร์ ไม่ใช้ localStorage เป็นฐานข้อมูลหลัก)
-- ---------------------------------------------------------------------
create table public.carts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references public.profiles (id) on delete cascade,
  anon_token_hash text unique,
  updated_at timestamptz not null default now(),
  check (user_id is not null or anon_token_hash is not null)
);

create table public.cart_items (
  id uuid primary key default gen_random_uuid(),
  cart_id uuid not null references public.carts (id) on delete cascade,
  variant_id uuid not null references public.product_variants (id) on delete cascade,
  quantity integer not null default 1 check (quantity between 1 and 10),
  player_uid text not null default '',
  added_at timestamptz not null default now(),
  unique (cart_id, variant_id, player_uid)
);

-- ---------------------------------------------------------------------
-- membership plans
-- ---------------------------------------------------------------------
create table public.membership_plans (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  name text not null,
  price_satang bigint not null default 0 check (price_satang >= 0),
  duration_days integer check (duration_days is null or duration_days > 0),
  discount_percent smallint not null default 0 check (discount_percent between 0 and 90),
  star_multiplier numeric(3, 1) not null default 1.0 check (star_multiplier > 0),
  perks text[] not null default '{}',
  sort integer not null default 0,
  active boolean not null default true
);

-- ---------------------------------------------------------------------
-- coupons, promotions, referrals
-- ---------------------------------------------------------------------
create table public.coupons (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  description text,
  discount_percent smallint check (discount_percent between 1 and 90),
  discount_satang bigint check (discount_satang > 0),
  max_discount_satang bigint,
  min_spend_satang bigint not null default 0,
  max_uses integer,
  max_uses_per_user integer not null default 1,
  used_count integer not null default 0,
  vip_only boolean not null default false,
  starts_at timestamptz,
  expires_at timestamptz,
  active boolean not null default true,
  check ((discount_percent is null) <> (discount_satang is null))
);

create table public.promotions (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  kind public.promotion_kind not null default 'general',
  title text not null,
  description text,
  image_path text,
  discount_percent smallint check (discount_percent between 1 and 90),
  bundle_price_satang bigint check (bundle_price_satang > 0),
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean not null default true,
  check (ends_at is null or starts_at is null or ends_at > starts_at)
);

create table public.promotion_items (
  promotion_id uuid not null references public.promotions (id) on delete cascade,
  variant_id uuid not null references public.product_variants (id) on delete cascade,
  primary key (promotion_id, variant_id)
);

create table public.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references public.profiles (id),
  referee_id uuid not null unique references public.profiles (id),
  first_order_id uuid,
  rewarded_at timestamptz,
  created_at timestamptz not null default now(),
  check (referrer_id <> referee_id)
);

-- ---------------------------------------------------------------------
-- merchants & API keys (API v1 สำหรับร้านค้า/ตัวแทน)
-- ---------------------------------------------------------------------
create table public.merchants (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id),
  name text not null,
  credit_satang bigint not null default 0 check (credit_satang >= 0),
  webhook_url text,
  webhook_secret text not null default encode(gen_random_bytes(32), 'hex'),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references public.merchants (id) on delete cascade,
  mode public.api_key_mode not null,
  prefix text not null,
  key_hash text not null unique,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- orders
-- ---------------------------------------------------------------------
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  order_no text not null unique default ('VZX' || to_char(now() at time zone 'Asia/Bangkok', 'YYMMDD') || upper(substr(md5(gen_random_uuid()::text), 1, 6))),
  kind public.order_kind not null default 'purchase',
  channel public.order_channel not null default 'web',
  user_id uuid references public.profiles (id),
  merchant_id uuid references public.merchants (id),
  email text not null,
  subtotal_satang bigint not null check (subtotal_satang >= 0),
  discount_satang bigint not null default 0 check (discount_satang >= 0),
  amount_satang bigint not null check (amount_satang > 0),
  cost_satang bigint not null default 0,
  coupon_id uuid references public.coupons (id),
  membership_plan_id uuid references public.membership_plans (id),
  payment_method public.payment_method not null,
  status public.order_status not null default 'pending',
  reserved_until timestamptz,
  merchant_ref text,
  idempotency_key text,
  is_test boolean not null default false,
  paid_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (amount_satang = subtotal_satang - discount_satang),
  check (kind <> 'membership' or membership_plan_id is not null),
  unique (user_id, idempotency_key),
  unique (merchant_id, idempotency_key)
);
create index orders_user_idx on public.orders (user_id, created_at desc);
create index orders_status_idx on public.orders (status, created_at desc);
create index orders_reserved_idx on public.orders (reserved_until) where status = 'pending';
create index orders_paid_at_idx on public.orders (paid_at desc) where paid_at is not null;

alter table public.inventory add constraint inventory_reserved_order_fk foreign key (reserved_order_id) references public.orders (id) on delete set null;
alter table public.referrals add constraint referrals_first_order_fk foreign key (first_order_id) references public.orders (id);

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  variant_id uuid not null references public.product_variants (id),
  quantity integer not null default 1 check (quantity between 1 and 10),
  unit_price_satang bigint not null check (unit_price_satang > 0),
  unit_cost_satang bigint not null default 0,
  player_uid text,
  renewal_of uuid,
  delivery_note text,
  delivered_at timestamptz
);
create index order_items_order_idx on public.order_items (order_id);

alter table public.inventory add constraint inventory_delivered_item_fk foreign key (delivered_order_item_id) references public.order_items (id);

create table public.order_status_history (
  id bigint generated always as identity primary key,
  order_id uuid not null references public.orders (id) on delete cascade,
  from_status public.order_status,
  to_status public.order_status not null,
  changed_by uuid,
  note text,
  created_at timestamptz not null default now()
);
create index order_status_history_order_idx on public.order_status_history (order_id, created_at);

create table public.coupon_usages (
  id uuid primary key default gen_random_uuid(),
  coupon_id uuid not null references public.coupons (id),
  user_id uuid references public.profiles (id),
  order_id uuid not null unique references public.orders (id) on delete cascade,
  discount_satang bigint not null,
  used_at timestamptz not null default now()
);
create index coupon_usages_user_idx on public.coupon_usages (coupon_id, user_id);

-- ---------------------------------------------------------------------
-- payments
-- ---------------------------------------------------------------------
create table public.payments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  method public.payment_method not null,
  provider text not null default 'omise',
  provider_charge_id text unique,
  status public.payment_status not null default 'pending',
  amount_satang bigint not null check (amount_satang > 0),
  qr_url text,
  authorize_uri text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index payments_order_idx on public.payments (order_id);

create table public.payment_slips (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments (id) on delete cascade,
  storage_path text not null,
  declared_amount_satang bigint not null check (declared_amount_satang > 0),
  transferred_at timestamptz,
  status public.slip_status not null default 'pending',
  -- ผลตรวจสลิปอัตโนมัติ: transRef ซ้ำไม่ได้ทั้งระบบ (กันสลิปเดียวใช้หลายคำสั่งซื้อ)
  trans_ref text unique,
  verified_amount_satang bigint,
  verify_provider text,
  verify_result jsonb,
  auto_verified boolean not null default false,
  review_reason text,
  reviewed_by uuid references public.profiles (id),
  reviewed_at timestamptz,
  note text,
  created_at timestamptz not null default now()
);

create table public.payment_events (
  id text primary key, -- event id จากผู้ให้บริการ: กันรับซ้ำ
  provider text not null,
  type text not null,
  payment_id uuid references public.payments (id),
  received_at timestamptz not null default now()
);

create table public.refunds (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments (id),
  amount_satang bigint not null check (amount_satang > 0),
  reason text not null,
  provider_refund_id text unique,
  status text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  created_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- memberships & subscriptions
-- ---------------------------------------------------------------------
create table public.user_memberships (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  plan_id uuid not null references public.membership_plans (id),
  order_id uuid references public.orders (id),
  starts_at timestamptz not null default now(),
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create index user_memberships_active_idx on public.user_memberships (user_id, expires_at desc);

create table public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete cascade,
  order_item_id uuid not null unique references public.order_items (id),
  variant_id uuid not null references public.product_variants (id),
  starts_at timestamptz not null default now(),
  expires_at timestamptz not null,
  status public.subscription_status not null default 'active',
  reminder_sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index subscriptions_expiry_idx on public.subscriptions (expires_at) where status = 'active';
create index subscriptions_user_idx on public.subscriptions (user_id, expires_at desc);

-- ---------------------------------------------------------------------
-- reviews
-- ---------------------------------------------------------------------
create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  order_item_id uuid not null unique references public.order_items (id),
  product_id uuid not null references public.products (id),
  user_id uuid not null references public.profiles (id),
  rating smallint not null check (rating between 1 and 5),
  body text check (char_length(body) <= 1000),
  status public.review_status not null default 'pending',
  moderated_by uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index reviews_product_idx on public.reviews (product_id, created_at desc) where status = 'published';

create table public.review_images (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.reviews (id) on delete cascade,
  storage_path text not null,
  sort integer not null default 0
);

-- ---------------------------------------------------------------------
-- stars & rewards (ledger)
-- ---------------------------------------------------------------------
create table public.star_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id),
  delta integer not null check (delta <> 0),
  reason text not null check (reason in ('order', 'review', 'referral', 'redeem', 'expire', 'adjust')),
  ref_id uuid,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (reason, ref_id)
);
create index star_transactions_user_idx on public.star_transactions (user_id, created_at desc);

create table public.rewards (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text,
  image_path text,
  stars_cost integer not null check (stars_cost > 0),
  reward_type text not null default 'coupon' check (reward_type in ('coupon', 'discount', 'free_package', 'gift')),
  coupon_template_id uuid references public.coupons (id),
  stock integer check (stock is null or stock >= 0),
  active boolean not null default true
);

create table public.redemptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id),
  reward_id uuid not null references public.rewards (id),
  stars_spent integer not null,
  request_key text not null,
  status text not null default 'pending' check (status in ('pending', 'fulfilled', 'cancelled')),
  created_at timestamptz not null default now(),
  unique (user_id, request_key)
);

-- ---------------------------------------------------------------------
-- support
-- ---------------------------------------------------------------------
create table public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  ticket_no text not null unique default ('TK' || upper(substr(md5(gen_random_uuid()::text), 1, 8))),
  user_id uuid references public.profiles (id),
  email text not null,
  order_id uuid references public.orders (id),
  subject text not null check (char_length(subject) <= 160),
  status public.ticket_status not null default 'open',
  assigned_to uuid references public.profiles (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index support_tickets_user_idx on public.support_tickets (user_id, created_at desc);
create index support_tickets_status_idx on public.support_tickets (status, updated_at desc);

create table public.support_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets (id) on delete cascade,
  author_id uuid references public.profiles (id),
  is_staff boolean not null default false,
  body text not null check (char_length(body) <= 4000),
  attachment_path text,
  created_at timestamptz not null default now()
);

create table public.warranty_claims (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null unique references public.support_tickets (id) on delete cascade,
  order_item_id uuid not null references public.order_items (id),
  status public.claim_status not null default 'submitted',
  resolution_note text,
  replaced_inventory_id uuid references public.inventory (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- content & system
-- ---------------------------------------------------------------------
create table public.site_sections (
  key public.home_section primary key,
  enabled boolean not null default true,
  sort integer not null,
  settings jsonb not null default '{}'
);

create table public.banners (
  id uuid primary key default gen_random_uuid(),
  placement text not null check (placement in ('hero', 'promo')),
  title text not null,
  subtitle text,
  image_path text,
  link text,
  sort integer not null default 0,
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean not null default true
);

create table public.announcements (
  id uuid primary key default gen_random_uuid(),
  message text not null,
  link text,
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean not null default true
);

create table public.faqs (
  id uuid primary key default gen_random_uuid(),
  question text not null,
  answer text not null,
  sort integer not null default 0,
  active boolean not null default true
);

-- ชื่อร้าน โลโก้ สี ธีม ช่องทางติดต่อ LINE OA โซเชียล ข้อมูลชำระเงิน เงื่อนไข นโยบาย กติกาดาว feature flags
create table public.store_settings (
  key text primary key,
  value jsonb not null,
  is_public boolean not null default true,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  type text not null,
  title text not null,
  body text,
  link text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_user_idx on public.notifications (user_id, created_at desc);

create table public.favorites (
  user_id uuid not null references public.profiles (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, product_id)
);

create table public.audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid,
  action text not null,
  table_name text not null,
  record_id text,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_table_idx on public.audit_logs (table_name, created_at desc);
create index audit_logs_actor_idx on public.audit_logs (actor_id, created_at desc);

-- ---------------------------------------------------------------------
-- triggers
-- ---------------------------------------------------------------------
create function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end; $$;

create trigger products_touch before update on public.products for each row execute function public.touch_updated_at();
create trigger orders_touch before update on public.orders for each row execute function public.touch_updated_at();
create trigger payments_touch before update on public.payments for each row execute function public.touch_updated_at();
create trigger tickets_touch before update on public.support_tickets for each row execute function public.touch_updated_at();
create trigger claims_touch before update on public.warranty_claims for each row execute function public.touch_updated_at();
create trigger settings_touch before update on public.store_settings for each row execute function public.touch_updated_at();

create function public.log_order_status() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    insert into public.order_status_history (order_id, from_status, to_status, changed_by)
    values (new.id, case when tg_op = 'UPDATE' then old.status end, new.status, (select auth.uid()));
  end if;
  return new;
end;
$$;
create trigger orders_status_history after insert or update of status on public.orders
  for each row execute function public.log_order_status();

-- audit log ทุกการแก้ไขข้อมูลหลังบ้าน (ไม่เก็บ ciphertext ของสต๊อก)
create function public.audit_row() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb; v_after jsonb;
begin
  v_before := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) - 'secret_ciphertext' end;
  v_after := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) - 'secret_ciphertext' end;
  insert into public.audit_logs (actor_id, action, table_name, record_id, before, after)
  values ((select auth.uid()), lower(tg_op), tg_table_name,
          coalesce(v_after ->> 'id', v_before ->> 'id', v_after ->> 'key', v_before ->> 'key'), v_before, v_after);
  return coalesce(new, old);
end;
$$;

do $$
declare t text;
begin
  foreach t in array array[
    'categories','products','product_variants','product_addons','inventory','membership_plans','coupons','promotions',
    'rewards','banners','announcements','faqs','site_sections','store_settings','user_roles','role_permissions',
    'refunds','payment_slips','warranty_claims'
  ] loop
    execute format('create trigger %I after insert or update or delete on public.%I for each row execute function public.audit_row()', t || '_audit', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- อ่านสาธารณะ (เฉพาะที่เปิดใช้งาน)
create policy "public read" on public.categories for select using (active or public.is_staff());
create policy "public read" on public.products for select using (status in ('active', 'out_of_stock') or public.is_staff());
create policy "public read" on public.product_images for select using (true);
create policy "public read" on public.product_variants for select using (active or public.is_staff());
create policy "public read" on public.product_addons for select using (active or public.is_staff());
create policy "public read" on public.membership_plans for select using (active or public.is_staff());
create policy "public read" on public.promotions for select using (active or public.is_staff());
create policy "public read" on public.promotion_items for select using (true);
create policy "public read" on public.rewards for select using (active or public.is_staff());
create policy "public read" on public.site_sections for select using (true);
create policy "public read" on public.banners for select using ((active and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())) or public.is_staff());
create policy "public read" on public.announcements for select using ((active and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())) or public.is_staff());
create policy "public read" on public.faqs for select using (active or public.is_staff());
create policy "public read" on public.store_settings for select using (is_public or public.has_permission('settings.manage'));
create policy "public read" on public.reviews for select using (status = 'published' or user_id = (select auth.uid()) or public.has_permission('reviews.moderate'));
create policy "public read" on public.review_images for select using (
  exists (select 1 from public.reviews r where r.id = review_id and (r.status = 'published' or r.user_id = (select auth.uid())))
);
create policy "public read" on public.roles for select using (true);

-- ต้นทุนเห็นเฉพาะหลังบ้าน (service role)
revoke select on public.product_variants from anon, authenticated;
grant select (id, product_id, code, name, account_type, duration_days, original_price_satang, sale_price_satang,
  delivery_mode, stock_counter, low_stock_threshold, devices, warranty, warranty_days, renewable, active, sort)
  on public.product_variants to anon, authenticated;

-- เขียนตามสิทธิ์ (RBAC) — backend ตรวจซ้ำทุกครั้ง
create policy "rbac write" on public.categories for all using (public.has_permission('products.manage')) with check (public.has_permission('products.manage'));
create policy "rbac write" on public.products for all using (public.has_permission('products.manage')) with check (public.has_permission('products.manage'));
create policy "rbac write" on public.product_images for all using (public.has_permission('products.manage')) with check (public.has_permission('products.manage'));
create policy "rbac write" on public.product_variants for all using (public.has_permission('products.manage')) with check (public.has_permission('products.manage'));
create policy "rbac write" on public.product_addons for all using (public.has_permission('products.manage')) with check (public.has_permission('products.manage'));
create policy "rbac write" on public.membership_plans for all using (public.has_permission('memberships.manage')) with check (public.has_permission('memberships.manage'));
create policy "rbac write" on public.coupons for all using (public.has_permission('coupons.manage')) with check (public.has_permission('coupons.manage'));
create policy "rbac write" on public.promotions for all using (public.has_permission('promotions.manage')) with check (public.has_permission('promotions.manage'));
create policy "rbac write" on public.promotion_items for all using (public.has_permission('promotions.manage')) with check (public.has_permission('promotions.manage'));
create policy "rbac write" on public.rewards for all using (public.has_permission('rewards.manage')) with check (public.has_permission('rewards.manage'));
create policy "rbac write" on public.site_sections for all using (public.has_permission('content.manage')) with check (public.has_permission('content.manage'));
create policy "rbac write" on public.banners for all using (public.has_permission('content.manage')) with check (public.has_permission('content.manage'));
create policy "rbac write" on public.announcements for all using (public.has_permission('content.manage')) with check (public.has_permission('content.manage'));
create policy "rbac write" on public.faqs for all using (public.has_permission('content.manage')) with check (public.has_permission('content.manage'));
create policy "rbac write" on public.store_settings for all using (public.has_permission('settings.manage')) with check (public.has_permission('settings.manage'));
create policy "rbac moderate" on public.reviews for update using (public.has_permission('reviews.moderate')) with check (public.has_permission('reviews.moderate'));
create policy "rbac read" on public.inventory for select using (public.has_permission('inventory.manage'));
revoke select (secret_ciphertext) on public.inventory from anon, authenticated;
create policy "rbac read" on public.audit_logs for select using (public.has_permission('audit.read'));
create policy "rbac read" on public.permissions for select using (public.is_staff());
create policy "rbac read" on public.role_permissions for select using (public.is_staff());
create policy "rbac manage" on public.user_roles for all using (public.has_permission('staff.manage')) with check (public.has_permission('staff.manage'));
create policy "own roles" on public.user_roles for select using (user_id = (select auth.uid()));

-- ลูกค้าเข้าถึงเฉพาะข้อมูลของตนเอง
create policy "own" on public.profiles for select using (id = (select auth.uid()) or public.has_permission('customers.read'));
create policy "own update" on public.profiles for update using (id = (select auth.uid())) with check (id = (select auth.uid()));
revoke update on public.profiles from authenticated;
grant update (display_name, phone, avatar_path, marketing_consent) on public.profiles to authenticated;

create policy "own" on public.carts for select using (user_id = (select auth.uid()));
create policy "own" on public.cart_items for select using (exists (select 1 from public.carts c where c.id = cart_id and c.user_id = (select auth.uid())));
create policy "own" on public.orders for select using (user_id = (select auth.uid()) or public.has_permission('orders.manage'));
create policy "own" on public.order_items for select using (exists (select 1 from public.orders o where o.id = order_id and (o.user_id = (select auth.uid()) or public.has_permission('orders.manage'))));
create policy "own" on public.order_status_history for select using (exists (select 1 from public.orders o where o.id = order_id and (o.user_id = (select auth.uid()) or public.has_permission('orders.manage'))));
create policy "own" on public.payments for select using (exists (select 1 from public.orders o where o.id = order_id and (o.user_id = (select auth.uid()) or public.has_permission('payments.manage'))));
create policy "own" on public.payment_slips for select using (exists (select 1 from public.payments p join public.orders o on o.id = p.order_id where p.id = payment_id and (o.user_id = (select auth.uid()) or public.has_permission('payments.manage'))));
create policy "staff" on public.refunds for select using (public.has_permission('payments.manage'));
create policy "own" on public.coupon_usages for select using (user_id = (select auth.uid()) or public.has_permission('coupons.manage'));
create policy "own" on public.user_memberships for select using (user_id = (select auth.uid()) or public.has_permission('memberships.manage'));
create policy "own" on public.subscriptions for select using (user_id = (select auth.uid()) or public.has_permission('orders.manage'));
create policy "own" on public.star_transactions for select using (user_id = (select auth.uid()) or public.has_permission('rewards.manage'));
create policy "own" on public.redemptions for select using (user_id = (select auth.uid()) or public.has_permission('rewards.manage'));
create policy "own" on public.referrals for select using (referrer_id = (select auth.uid()) or referee_id = (select auth.uid()));
create policy "own" on public.support_tickets for select using (user_id = (select auth.uid()) or public.has_permission('support.manage'));
create policy "own" on public.support_messages for select using (exists (select 1 from public.support_tickets t where t.id = ticket_id and (t.user_id = (select auth.uid()) or public.has_permission('support.manage'))));
create policy "own" on public.warranty_claims for select using (exists (select 1 from public.support_tickets t where t.id = ticket_id and (t.user_id = (select auth.uid()) or public.has_permission('support.manage'))));
create policy "own" on public.notifications for select using (user_id = (select auth.uid()));
create policy "own mark read" on public.notifications for update using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke update on public.notifications from authenticated;
grant update (read_at) on public.notifications to authenticated;
create policy "own" on public.favorites for all using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "owner" on public.merchants for select using (owner_id = (select auth.uid()));
create policy "owner" on public.api_keys for select using (exists (select 1 from public.merchants m where m.id = merchant_id and m.owner_id = (select auth.uid())));
revoke select (key_hash) on public.api_keys from anon, authenticated;
revoke select (webhook_secret) on public.merchants from anon, authenticated;
-- payment_events: ไม่มี policy = service role เท่านั้น

-- ---------------------------------------------------------------------
-- business functions (service role only) — ทุกฟังก์ชันเป็น transaction เดียว
-- ---------------------------------------------------------------------

/* จองสต๊อก: ล็อกแถวด้วย FOR UPDATE SKIP LOCKED ลูกค้าหลายคนซื้อชิ้นสุดท้ายพร้อมกันจะได้แค่คนเดียว */
create function public.reserve_order_stock(p_order uuid, p_minutes integer default 15)
returns void language plpgsql security definer set search_path = '' as $$
declare v_item record; v_got integer; v_until timestamptz := now() + make_interval(mins => p_minutes);
begin
  for v_item in
    select i.id, i.variant_id, i.quantity, i.renewal_of, v.delivery_mode
      from public.order_items i join public.product_variants v on v.id = i.variant_id
     where i.order_id = p_order
  loop
    if v_item.renewal_of is not null then
      continue; -- ต่ออายุ: ไม่ใช้สต๊อกใหม่
    elsif v_item.delivery_mode = 'inventory' then
      with picked as (
        select id from public.inventory
         where variant_id = v_item.variant_id and status = 'available'
         order by created_at
         limit v_item.quantity
         for update skip locked
      )
      update public.inventory inv
         set status = 'reserved', reserved_order_id = p_order, reserved_until = v_until
        from picked where inv.id = picked.id;
      get diagnostics v_got = row_count;
      if v_got < v_item.quantity then raise exception 'out_of_stock:%', v_item.variant_id; end if;
    else
      update public.product_variants set stock_counter = stock_counter - v_item.quantity
       where id = v_item.variant_id and stock_counter is not null and stock_counter >= v_item.quantity;
      if not found and exists (select 1 from public.product_variants where id = v_item.variant_id and stock_counter is not null) then
        raise exception 'out_of_stock:%', v_item.variant_id;
      end if;
    end if;
  end loop;
  update public.orders set reserved_until = v_until where id = p_order;
end;
$$;

/* คืนสต๊อกของคำสั่งซื้อที่ยังไม่จ่าย */
create function public.release_order_stock(p_order uuid, p_status public.order_status default 'expired')
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_item record;
begin
  update public.orders set status = p_status, reserved_until = null where id = p_order and status = 'pending';
  if not found then return false; end if;
  update public.inventory set status = 'available', reserved_order_id = null, reserved_until = null
   where reserved_order_id = p_order and status = 'reserved';
  for v_item in
    select i.variant_id, i.quantity from public.order_items i join public.product_variants v on v.id = i.variant_id
     where i.order_id = p_order and v.delivery_mode <> 'inventory' and i.renewal_of is null
  loop
    update public.product_variants set stock_counter = stock_counter + v_item.quantity
     where id = v_item.variant_id and stock_counter is not null;
  end loop;
  update public.payments set status = 'expired' where order_id = p_order and status = 'pending';
  return true;
end;
$$;

create function public.release_expired_reservations() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_order uuid; v_count integer := 0;
begin
  for v_order in select id from public.orders where status = 'pending' and reserved_until < now() for update skip locked loop
    if public.release_order_stock(v_order, 'expired') then v_count := v_count + 1; end if;
  end loop;
  return v_count;
end;
$$;

create function public.stars_apply(p_user uuid, p_delta integer, p_reason text, p_ref uuid, p_expires timestamptz default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare v_stars integer;
begin
  if p_delta = 0 then return null; end if;
  insert into public.star_transactions (user_id, delta, reason, ref_id, expires_at) values (p_user, p_delta, p_reason, p_ref, p_expires);
  update public.profiles set stars = stars + p_delta where id = p_user returning stars into v_stars;
  return v_stars; -- check (stars >= 0) กันใช้ดาวเกิน
end;
$$;

/* ยืนยันการชำระเงิน → paid, ส่งมอบสต๊อกที่จองไว้, สร้าง/ต่อ subscription, ให้ดาว, บันทึกคูปอง, เปิด VIP
   คืน true เมื่อเปลี่ยนสถานะจริง (webhook ซ้ำได้ false) */
create function public.mark_order_paid(p_order uuid, p_payment uuid, p_amount bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype; v_item record; v_mult numeric; v_rules jsonb; v_all_auto boolean := true; v_days integer;
  v_got integer; v_more integer;
begin
  select * into v_order from public.orders where id = p_order for update;
  if not found then raise exception 'order_not_found'; end if;
  if v_order.status <> 'pending' then return false; end if;
  if v_order.amount_satang <> p_amount then raise exception 'amount_mismatch'; end if;

  update public.payments set status = 'successful' where id = p_payment and order_id = p_order;
  update public.orders set status = 'paid', paid_at = now(), reserved_until = null where id = p_order;

  for v_item in
    select i.id, i.quantity, i.renewal_of, v.id as variant_id, v.delivery_mode, v.duration_days, v.product_id
      from public.order_items i join public.product_variants v on v.id = i.variant_id
     where i.order_id = p_order
  loop
    if v_item.renewal_of is not null then
      update public.order_items set delivered_at = now() where id = v_item.id;
    elsif v_item.delivery_mode = 'inventory' then
      update public.inventory
         set status = 'delivered', delivered_order_item_id = v_item.id, delivered_at = now(), reserved_until = null
       where reserved_order_id = p_order and variant_id = v_item.variant_id and status = 'reserved';
      get diagnostics v_got = row_count;
      if v_got < v_item.quantity then
        -- การจองหมดอายุก่อนเงินเข้า: ลองหยิบของที่ยังว่างอยู่ ถ้าไม่พอให้แอดมินจัดการ (ส่งภายหลังหรือคืนเงิน)
        with picked as (
          select id from public.inventory
           where variant_id = v_item.variant_id and status = 'available'
           order by created_at limit (v_item.quantity - v_got) for update skip locked
        )
        update public.inventory inv
           set status = 'delivered', reserved_order_id = p_order, delivered_order_item_id = v_item.id, delivered_at = now()
          from picked where inv.id = picked.id;
        get diagnostics v_more = row_count;
        if v_got + v_more < v_item.quantity then
          v_all_auto := false;
          update public.order_items set delivery_note = 'awaiting_stock' where id = v_item.id;
          continue;
        end if;
      end if;
      update public.order_items set delivered_at = now() where id = v_item.id;
    else
      v_all_auto := false; -- manual/provider: แอดมินหรือ job ส่งมอบต่อ
    end if;

    if v_item.duration_days is not null and v_order.user_id is not null then
      if v_item.renewal_of is not null then
        update public.subscriptions
           set expires_at = greatest(expires_at, now()) + make_interval(days => v_item.duration_days * v_item.quantity),
               status = 'active', reminder_sent_at = null
         where order_item_id = v_item.renewal_of and user_id = v_order.user_id;
      else
        insert into public.subscriptions (user_id, order_item_id, variant_id, expires_at)
        values (v_order.user_id, v_item.id, v_item.variant_id, now() + make_interval(days => v_item.duration_days * v_item.quantity));
      end if;
    end if;

    update public.products set sold_count = sold_count + v_item.quantity where id = v_item.product_id;
  end loop;

  if v_order.coupon_id is not null then
    insert into public.coupon_usages (coupon_id, user_id, order_id, discount_satang)
    values (v_order.coupon_id, v_order.user_id, p_order, v_order.discount_satang);
    update public.coupons set used_count = used_count + 1 where id = v_order.coupon_id;
  end if;

  if v_order.kind = 'membership' then
    select duration_days into v_days from public.membership_plans where id = v_order.membership_plan_id;
    insert into public.user_memberships (user_id, plan_id, order_id, starts_at, expires_at)
    select v_order.user_id, v_order.membership_plan_id, p_order, now(),
           greatest(now(), coalesce((select max(expires_at) from public.user_memberships where user_id = v_order.user_id), now()))
             + make_interval(days => coalesce(v_days, 36500));
  end if;

  if v_order.user_id is not null then
    select value into v_rules from public.store_settings where key = 'star_rules';
    select coalesce(max(mp.star_multiplier), 1) into v_mult
      from public.user_memberships um join public.membership_plans mp on mp.id = um.plan_id
     where um.user_id = v_order.user_id and (um.expires_at is null or um.expires_at > now());
    perform public.stars_apply(
      v_order.user_id,
      floor(v_order.amount_satang::numeric / coalesce((v_rules ->> 'satang_per_star')::numeric, 1000) * v_mult)::integer,
      'order', p_order,
      now() + make_interval(days => coalesce((v_rules ->> 'expire_days')::integer, 365))
    );
  end if;

  -- แนะนำเพื่อน: ให้ดาวผู้แนะนำครั้งเดียวเมื่อผู้ถูกแนะนำชำระคำสั่งซื้อแรก
  if v_order.user_id is not null then
    with r as (
      update public.referrals set first_order_id = p_order, rewarded_at = now()
       where referee_id = v_order.user_id and rewarded_at is null
      returning id, referrer_id
    )
    select public.stars_apply(r.referrer_id, coalesce((v_rules ->> 'referral_stars')::integer, 0), 'referral', r.id) into v_days from r
     where coalesce((v_rules ->> 'referral_stars')::integer, 0) > 0;
  end if;

  if v_all_auto then
    update public.orders set status = 'delivered', delivered_at = now() where id = p_order;
  else
    update public.orders set status = 'processing' where id = p_order;
  end if;
  return true;
end;
$$;

/* ส่วนลด VIP ปัจจุบันของผู้ใช้ (เปอร์เซ็นต์) */
create function public.current_vip_discount(p_user uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select coalesce(max(mp.discount_percent), 0)::integer
    from public.user_memberships um join public.membership_plans mp on mp.id = um.plan_id
   where um.user_id = p_user and (um.expires_at is null or um.expires_at > now());
$$;

/* ตรวจคูปองและคำนวณส่วนลด (คืน id, ส่วนลดสตางค์) */
create function public.evaluate_coupon(p_code text, p_user uuid, p_subtotal bigint)
returns table (coupon_id uuid, discount_satang bigint)
language plpgsql stable security definer set search_path = '' as $$
declare c public.coupons%rowtype; v_used integer; v_discount bigint;
begin
  select * into c from public.coupons where upper(code) = upper(trim(p_code)) and active;
  if not found then raise exception 'coupon_invalid'; end if;
  if (c.starts_at is not null and c.starts_at > now()) or (c.expires_at is not null and c.expires_at <= now()) then raise exception 'coupon_expired'; end if;
  if p_subtotal < c.min_spend_satang then raise exception 'coupon_min_spend'; end if;
  if c.max_uses is not null and c.used_count >= c.max_uses then raise exception 'coupon_used_up'; end if;
  if p_user is null and (c.vip_only or c.max_uses_per_user is not null) then raise exception 'coupon_login_required'; end if;
  if c.vip_only and public.current_vip_discount(p_user) = 0
     and not exists (select 1 from public.user_memberships where user_id = p_user and (expires_at is null or expires_at > now())) then
    raise exception 'coupon_vip_only';
  end if;
  if p_user is not null then
    select count(*) into v_used from public.coupon_usages cu where cu.coupon_id = c.id and cu.user_id = p_user;
    if v_used >= c.max_uses_per_user then raise exception 'coupon_already_used'; end if;
  end if;
  v_discount := coalesce(c.discount_satang, floor(p_subtotal * c.discount_percent / 100.0)::bigint);
  if c.max_discount_satang is not null then v_discount := least(v_discount, c.max_discount_satang); end if;
  return query select c.id, least(v_discount, p_subtotal);
end;
$$;

/* สร้างคำสั่งซื้อ: ราคา/ต้นทุน/ส่วนลดคำนวณจากฐานข้อมูลเท่านั้น + จองสต๊อก ใน transaction เดียว
   p_items = [{"variant_id": uuid, "quantity": int, "player_uid": text?, "renewal_of": uuid?}] */
create function public.place_order(
  p_user uuid, p_email text, p_items jsonb, p_payment_method public.payment_method,
  p_coupon_code text default null, p_idempotency_key text default null, p_hold_minutes integer default 15
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order uuid; v_item jsonb; v_var record; v_qty integer; v_uid text;
  v_subtotal bigint := 0; v_cost bigint := 0; v_vip integer; v_discount bigint := 0;
  v_coupon uuid; v_coupon_discount bigint := 0;
begin
  if p_idempotency_key is not null and p_user is not null then
    select id into v_order from public.orders where user_id = p_user and idempotency_key = p_idempotency_key;
    if v_order is not null then return v_order; end if;
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 or jsonb_array_length(p_items) > 20 then
    raise exception 'cart_invalid';
  end if;

  -- รวมยอดก่อน (ตรวจสินค้า/ราคา)
  for v_item in select * from jsonb_array_elements(p_items) loop
    select v.*, p.requires_uid, p.status as product_status into v_var
      from public.product_variants v join public.products p on p.id = v.product_id
     where v.id = (v_item ->> 'variant_id')::uuid and v.active;
    if not found or v_var.product_status <> 'active' then raise exception 'variant_unavailable:%', v_item ->> 'variant_id'; end if;
    v_qty := coalesce((v_item ->> 'quantity')::integer, 1);
    if v_qty < 1 or v_qty > 10 then raise exception 'quantity_invalid'; end if;
    v_uid := nullif(trim(v_item ->> 'player_uid'), '');
    if v_var.requires_uid and v_uid is null then raise exception 'player_uid_required:%', v_var.id; end if;
    if v_item ? 'renewal_of' and (v_item ->> 'renewal_of') is not null then
      if not v_var.renewable or p_user is null or not exists (
        select 1 from public.subscriptions s where s.order_item_id = (v_item ->> 'renewal_of')::uuid and s.user_id = p_user and s.variant_id = v_var.id
      ) then raise exception 'renewal_invalid'; end if;
    end if;
    v_subtotal := v_subtotal + v_var.sale_price_satang * v_qty;
    v_cost := v_cost + coalesce(v_var.cost_price_satang, 0) * v_qty;
  end loop;

  if p_user is not null then
    v_vip := public.current_vip_discount(p_user);
    v_discount := floor(v_subtotal * v_vip / 100.0)::bigint;
  end if;
  if p_coupon_code is not null and length(trim(p_coupon_code)) > 0 then
    select e.coupon_id, e.discount_satang into v_coupon, v_coupon_discount
      from public.evaluate_coupon(p_coupon_code, p_user, v_subtotal - v_discount) e;
    v_discount := v_discount + v_coupon_discount;
  end if;
  if v_subtotal - v_discount < 2000 and p_payment_method <> 'merchant_credit' then
    raise exception 'amount_too_low'; -- ช่องทางชำระเงินออนไลน์กำหนดขั้นต่ำ 20 บาท
  end if;

  insert into public.orders (user_id, email, subtotal_satang, discount_satang, amount_satang, cost_satang, coupon_id,
                             payment_method, idempotency_key)
  values (p_user, lower(trim(p_email)), v_subtotal, v_discount, v_subtotal - v_discount, v_cost, v_coupon,
          p_payment_method, p_idempotency_key)
  returning id into v_order;

  insert into public.order_items (order_id, variant_id, quantity, unit_price_satang, unit_cost_satang, player_uid, renewal_of)
  select v_order, v.id, coalesce((it ->> 'quantity')::integer, 1), v.sale_price_satang, coalesce(v.cost_price_satang, 0),
         nullif(trim(it ->> 'player_uid'), ''), (it ->> 'renewal_of')::uuid
    from jsonb_array_elements(p_items) it
    join public.product_variants v on v.id = (it ->> 'variant_id')::uuid;

  perform public.reserve_order_stock(v_order, p_hold_minutes);
  return v_order;
end;
$$;

create function public.place_membership_order(p_user uuid, p_email text, p_plan_code text, p_payment_method public.payment_method)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_plan public.membership_plans%rowtype; v_order uuid;
begin
  select * into v_plan from public.membership_plans where code = p_plan_code and active and price_satang >= 2000;
  if not found then raise exception 'plan_invalid'; end if;
  insert into public.orders (kind, user_id, email, subtotal_satang, amount_satang, membership_plan_id, payment_method, reserved_until)
  values ('membership', p_user, lower(trim(p_email)), v_plan.price_satang, v_plan.price_satang, v_plan.id, p_payment_method, now() + interval '30 minutes')
  returning id into v_order;
  return v_order;
end;
$$;

/* แอดมินยืนยันเงินเข้าสำหรับคำสั่งซื้อที่หมดเวลาไปแล้ว: จองสต๊อกใหม่ (ของหมด = error ให้คืนเงิน) แล้วยืนยันชำระ */
create function public.revive_and_mark_paid(p_order uuid, p_payment uuid, p_amount bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_status public.order_status;
begin
  select status into v_status from public.orders where id = p_order for update;
  if v_status in ('expired', 'failed', 'cancelled') then
    update public.orders set status = 'pending' where id = p_order;
    update public.payments set status = 'pending' where id = p_payment;
    perform public.reserve_order_stock(p_order, 30);
  end if;
  return public.mark_order_paid(p_order, p_payment, p_amount);
end;
$$;

create function public.redeem_reward(p_user uuid, p_reward uuid, p_request_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_cost integer; v_id uuid;
begin
  select id into v_id from public.redemptions where user_id = p_user and request_key = p_request_key;
  if v_id is not null then return v_id; end if; -- กดซ้ำได้ผลเดิม
  select stars_cost into v_cost from public.rewards where id = p_reward and active for update;
  if v_cost is null then raise exception 'reward_not_found'; end if;
  update public.rewards set stock = stock - 1 where id = p_reward and stock is not null;
  insert into public.redemptions (user_id, reward_id, stars_spent, request_key) values (p_user, p_reward, v_cost, p_request_key) returning id into v_id;
  perform public.stars_apply(p_user, -v_cost, 'redeem', v_id);
  return v_id;
end;
$$;

/* ตัดดาวที่หมดอายุ (job รายวัน) — ตัดไม่เกินยอดคงเหลือ */
create function public.expire_stars() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_row record; v_count integer := 0; v_cut integer;
begin
  for v_row in
    select t.id, t.user_id, t.delta from public.star_transactions t
     where t.delta > 0 and t.expires_at < now()
       and not exists (select 1 from public.star_transactions e where e.reason = 'expire' and e.ref_id = t.id)
  loop
    select least(v_row.delta, stars) into v_cut from public.profiles where id = v_row.user_id for update;
    if v_cut > 0 then
      perform public.stars_apply(v_row.user_id, -v_cut, 'expire', v_row.id);
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

create function public.refresh_product_rating(p_product uuid) returns void
language sql security definer set search_path = '' as $$
  update public.products p
     set rating_avg = coalesce((select round(avg(rating)::numeric, 1) from public.reviews where product_id = p_product and status = 'published'), 0),
         rating_count = (select count(*) from public.reviews where product_id = p_product and status = 'published')
   where p.id = p_product;
$$;

-- ---------------------------------------------------------------------
-- tax invoices (ใบกำกับภาษีเต็มรูป ลูกค้าขอเองหลังชำระเงิน ส่งทางอีเมล)
-- ---------------------------------------------------------------------
create table public.invoice_sequences (
  year integer primary key,
  last_no integer not null default 0
);

create table public.tax_invoices (
  id uuid primary key default gen_random_uuid(),
  invoice_no text not null unique,
  order_id uuid not null unique references public.orders (id),
  user_id uuid references public.profiles (id),
  buyer_name text not null check (char_length(buyer_name) between 2 and 200),
  buyer_tax_id text not null check (buyer_tax_id ~ '^[0-9]{13}$'),
  buyer_branch text not null default 'สำนักงานใหญ่',
  buyer_address text not null check (char_length(buyer_address) between 10 and 500),
  email text not null,
  seller jsonb not null,
  lines jsonb not null,
  subtotal_satang bigint not null,
  vat_rate numeric(4, 2) not null,
  vat_satang bigint not null,
  total_satang bigint not null,
  issued_at timestamptz not null default now(),
  emailed_at timestamptz,
  voided_at timestamptz,
  check (subtotal_satang + vat_satang = total_satang)
);
create index tax_invoices_user_idx on public.tax_invoices (user_id, issued_at desc);
alter table public.invoice_sequences enable row level security;
alter table public.tax_invoices enable row level security;
create policy "own" on public.tax_invoices for select using (user_id = (select auth.uid()) or public.has_permission('payments.manage'));
create trigger tax_invoices_audit after insert or update or delete on public.tax_invoices for each row execute function public.audit_row();

/* ออกใบกำกับภาษี: เฉพาะเจ้าของคำสั่งซื้อที่ชำระแล้ว ภายในระยะเวลาที่ร้านกำหนด
   เลขที่เรียงต่อเนื่องรายปีแบบ atomic · ขอซ้ำได้ใบเดิม · ราคาขายรวม VAT แล้ว (แยก VAT ออก) */
create function public.issue_tax_invoice(
  p_order uuid, p_user uuid, p_buyer_name text, p_buyer_tax_id text, p_buyer_branch text, p_buyer_address text, p_email text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_order public.orders%rowtype; v_tax jsonb; v_existing uuid; v_year integer; v_no integer;
  v_rate numeric; v_vat bigint; v_lines jsonb; v_id uuid; v_sum integer := 0; i integer;
begin
  select id into v_existing from public.tax_invoices where order_id = p_order and voided_at is null;
  if v_existing is not null then return v_existing; end if;

  select * into v_order from public.orders where id = p_order for update;
  if not found or v_order.user_id is distinct from p_user then raise exception 'order_not_found'; end if;
  if v_order.status not in ('paid', 'processing', 'delivered') or v_order.paid_at is null then raise exception 'invoice_not_paid'; end if;

  select value into v_tax from public.store_settings where key = 'tax';
  if v_tax is null or not coalesce((v_tax ->> 'vat_registered')::boolean, false) then raise exception 'invoice_disabled'; end if;
  if v_order.paid_at < now() - make_interval(days => coalesce((v_tax ->> 'request_days')::integer, 30)) then
    raise exception 'invoice_window_closed';
  end if;

  -- ตรวจ checksum เลขประจำตัวผู้เสียภาษี 13 หลัก
  if p_buyer_tax_id !~ '^[0-9]{13}$' then raise exception 'invoice_tax_id_invalid'; end if;
  for i in 1..12 loop v_sum := v_sum + substr(p_buyer_tax_id, i, 1)::integer * (14 - i); end loop;
  if (11 - v_sum % 11) % 10 <> substr(p_buyer_tax_id, 13, 1)::integer then raise exception 'invoice_tax_id_invalid'; end if;

  v_rate := coalesce((v_tax ->> 'vat_rate')::numeric, 7);
  v_vat := round(v_order.amount_satang * v_rate / (100 + v_rate));

  select coalesce(jsonb_agg(jsonb_build_object('name', p.name || ' · ' || v.name, 'quantity', it.quantity, 'unit_price_satang', it.unit_price_satang)), '[]'::jsonb)
    into v_lines
    from public.order_items it join public.product_variants v on v.id = it.variant_id join public.products p on p.id = v.product_id
   where it.order_id = p_order;
  if v_order.kind = 'membership' then
    select jsonb_build_array(jsonb_build_object('name', 'สมาชิก ' || name, 'quantity', 1, 'unit_price_satang', v_order.amount_satang))
      into v_lines from public.membership_plans where id = v_order.membership_plan_id;
  end if;
  if v_order.discount_satang > 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('name', 'ส่วนลด', 'quantity', 1, 'unit_price_satang', -v_order.discount_satang));
  end if;

  v_year := extract(year from now() at time zone 'Asia/Bangkok')::integer;
  insert into public.invoice_sequences (year, last_no) values (v_year, 1)
  on conflict (year) do update set last_no = public.invoice_sequences.last_no + 1
  returning last_no into v_no;

  insert into public.tax_invoices (invoice_no, order_id, user_id, buyer_name, buyer_tax_id, buyer_branch, buyer_address, email,
                                   seller, lines, subtotal_satang, vat_rate, vat_satang, total_satang)
  values (coalesce(v_tax ->> 'prefix', 'INV') || v_year::text || '-' || lpad(v_no::text, 6, '0'), p_order, p_user,
          trim(p_buyer_name), p_buyer_tax_id, coalesce(nullif(trim(p_buyer_branch), ''), 'สำนักงานใหญ่'), trim(p_buyer_address), lower(trim(p_email)),
          v_tax - 'vat_registered' - 'request_days' - 'prefix', v_lines,
          v_order.amount_satang - v_vat, v_rate, v_vat, v_order.amount_satang)
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------
-- read models
-- ---------------------------------------------------------------------
create view public.variant_stock with (security_invoker = true) as
  select v.id as variant_id, v.product_id, v.low_stock_threshold,
         case when v.delivery_mode = 'inventory'
              then (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'available')::integer
              else v.stock_counter end as available
    from public.product_variants v;

create function public.public_variant_stock(p_product uuid)
returns table (variant_id uuid, available integer)
language sql stable security definer set search_path = '' as $$
  select v.id, case when v.delivery_mode = 'inventory'
                    then (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'available')::integer
                    else v.stock_counter end
    from public.product_variants v where v.product_id = p_product and v.active;
$$;

create function public.recent_activity(p_limit integer default 8)
returns table (masked_user text, product_name text, variant_name text, at timestamptz)
language sql stable security definer set search_path = '' as $$
  select 'User#' || substr(md5(coalesce(o.user_id::text, o.id::text)), 1, 4), p.name, v.name, o.paid_at
    from public.orders o
    join public.order_items i on i.order_id = o.id
    join public.product_variants v on v.id = i.variant_id
    join public.products p on p.id = v.product_id
   where o.status in ('delivered', 'processing') and not o.is_test
   order by o.paid_at desc nulls last
   limit least(p_limit, 20);
$$;

create function public.shop_stats()
returns table (members bigint, products bigint, in_stock bigint, sold bigint)
language sql stable security definer set search_path = '' as $$
  select (select count(*) from public.profiles),
         (select count(*) from public.products where status = 'active'),
         (select coalesce(sum(case when v.delivery_mode = 'inventory'
                                   then (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'available')
                                   else v.stock_counter end), 0)
            from public.product_variants v where v.active),
         (select coalesce(sum(sold_count), 0) from public.products);
$$;

create function public.admin_dashboard(p_day date default (now() at time zone 'Asia/Bangkok')::date)
returns table (sales_satang bigint, orders bigint, gross_profit_satang bigint, new_members bigint, pending_slips bigint, open_claims bigint, low_stock bigint)
language plpgsql stable security definer set search_path = '' as $$
declare v_from timestamptz := p_day::timestamp at time zone 'Asia/Bangkok'; v_to timestamptz := (p_day + 1)::timestamp at time zone 'Asia/Bangkok';
begin
  if (select auth.uid()) is not null and not public.has_permission('reports.read') then
    raise exception 'forbidden';
  end if;
  return query
  select coalesce(sum(o.amount_satang), 0)::bigint,
         count(o.id),
         coalesce(sum(o.amount_satang - o.cost_satang), 0)::bigint,
         (select count(*) from public.profiles p where p.created_at >= v_from and p.created_at < v_to),
         (select count(*) from public.payment_slips s where s.status = 'pending'),
         (select count(*) from public.warranty_claims c where c.status in ('submitted', 'reviewing')),
         (select count(*) from public.product_variants v
           where v.active and (case when v.delivery_mode = 'inventory'
                                    then (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'available')
                                    else v.stock_counter end) <= v.low_stock_threshold)
    from public.orders o
   where o.paid_at >= v_from and o.paid_at < v_to and not o.is_test;
end;
$$;

-- ---------------------------------------------------------------------
-- reports (สิทธิ์ตรวจที่ backend: reports.read / reports.financial)
-- ---------------------------------------------------------------------
create function public.report_sales_daily(p_from date, p_to date)
returns table (day date, orders bigint, items bigint, sales_satang bigint, discount_satang bigint, cost_satang bigint)
language sql stable security definer set search_path = '' as $$
  select (o.paid_at at time zone 'Asia/Bangkok')::date,
         count(distinct o.id),
         coalesce(sum((select sum(quantity) from public.order_items i where i.order_id = o.id)), 0)::bigint,
         sum(o.amount_satang)::bigint, sum(o.discount_satang)::bigint, sum(o.cost_satang)::bigint
    from public.orders o
   where o.paid_at >= (p_from::timestamp at time zone 'Asia/Bangkok')
     and o.paid_at < ((p_to + 1)::timestamp at time zone 'Asia/Bangkok')
     and o.status in ('paid', 'processing', 'delivered') and not o.is_test
   group by 1 order by 1;
$$;

create function public.report_products(p_from date, p_to date)
returns table (product_name text, variant_name text, quantity bigint, sales_satang bigint, cost_satang bigint)
language sql stable security definer set search_path = '' as $$
  select p.name, v.name, sum(i.quantity)::bigint, sum(i.unit_price_satang * i.quantity)::bigint, sum(i.unit_cost_satang * i.quantity)::bigint
    from public.order_items i
    join public.orders o on o.id = i.order_id
    join public.product_variants v on v.id = i.variant_id
    join public.products p on p.id = v.product_id
   where o.paid_at >= (p_from::timestamp at time zone 'Asia/Bangkok')
     and o.paid_at < ((p_to + 1)::timestamp at time zone 'Asia/Bangkok')
     and o.status in ('paid', 'processing', 'delivered') and not o.is_test
   group by p.name, v.name order by 4 desc;
$$;

create function public.inventory_overview()
returns table (variant_id uuid, product_name text, variant_name text, delivery_mode public.delivery_mode,
               available integer, reserved integer, delivered integer, low_stock_threshold integer, active boolean)
language sql stable security definer set search_path = '' as $$
  select v.id, p.name, v.name, v.delivery_mode,
         case when v.delivery_mode = 'inventory' then (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'available')::integer else v.stock_counter end,
         (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'reserved')::integer,
         (select count(*) from public.inventory i where i.variant_id = v.id and i.status = 'delivered')::integer,
         v.low_stock_threshold, v.active
    from public.product_variants v join public.products p on p.id = v.product_id
   where p.status <> 'archived'
   order by p.sort, p.name, v.sort;
$$;

/* ยกเลิกการแลกรางวัล: คืนดาวและคืนสต๊อกรางวัลในธุรกรรมเดียว (ทำซ้ำไม่ได้เพราะเช็กสถานะ pending) */
create function public.cancel_redemption(p_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v public.redemptions;
begin
  update public.redemptions set status = 'cancelled' where id = p_id and status = 'pending' returning * into v;
  if not found then return false; end if;
  update public.rewards set stock = stock + 1 where id = v.reward_id and stock is not null;
  perform public.stars_apply(v.user_id, v.stars_spent, 'adjust', v.id);
  return true;
end;
$$;

revoke execute on function public.reserve_order_stock, public.release_order_stock, public.release_expired_reservations,
  public.stars_apply, public.mark_order_paid, public.redeem_reward, public.expire_stars,
  public.place_order, public.place_membership_order, public.evaluate_coupon, public.current_vip_discount, public.refresh_product_rating, public.issue_tax_invoice, public.revive_and_mark_paid,
  public.report_sales_daily, public.report_products, public.inventory_overview, public.cancel_redemption
  from public, anon, authenticated;
grant execute on function public.recent_activity, public.shop_stats, public.public_variant_stock to anon, authenticated;
revoke execute on function public.admin_dashboard from public, anon;
grant execute on function public.admin_dashboard to authenticated;
