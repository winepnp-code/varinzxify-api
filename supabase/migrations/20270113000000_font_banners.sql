-- =====================================================================
-- แบนเนอร์โปรร้านฟอนต์ (สไลด์ด้านบนหน้า /fonts เท่านั้น)
--   แอดมินตั้งที่ /admin/r/font_banners: เลือกฟอนต์/ชุดฟอนต์ด้วย slug + ประเภทสิทธิ์
--   ราคา / ราคาเต็ม / "ประหยัด X.-" คำนวณที่ API จากแพ็กเกจจริง (fonts/font.service.ts → bannersFor)
--   รูปอยู่ bucket สาธารณะ product-images/banners/ (ตัวอัปโหลดรูปเดียวกับแบนเนอร์หน้าแรก)
-- =====================================================================

create table public.font_banners (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 80),
  -- ว่าง = หน้าเว็บสร้างให้เอง เช่น "ชุด 10 ฟอนต์ · สำหรับ Commercial · ถึง 28 ธ.ค. 2569"
  subtitle text check (subtitle is null or char_length(subtitle) <= 200),
  image_path text check (image_path is null or image_path ~ '^banners/[0-9a-f-]{36}\.(webp|png|jpg|avif)$'),
  -- ฟอนต์หรือชุดฟอนต์ที่โปรโมต (slug ของสินค้า kind = font) · ไม่เจอ/ปิดขาย = ไม่แสดงแบนเนอร์นี้
  product_slug text not null check (char_length(product_slug) between 1 and 120),
  -- ราคาของประเภทสิทธิ์ไหน (ว่าง = สิทธิ์ที่ร้านแนะนำ หรือถูกสุด)
  tier_code text references public.font_license_tiers (code) on update cascade on delete set null,
  -- ป้ายมุม (ว่าง = "ประหยัด X.-" อัตโนมัติ)
  badge text check (badge is null or char_length(badge) <= 30),
  button_label text check (button_label is null or char_length(button_label) <= 30),
  -- สีพื้นการ์ด = ชื่อ token pastel ของธีม (เปลี่ยนตามธีม/โหมดมืด)
  color text not null default 'peach' check (color in ('lavender', 'mint', 'peach', 'pink', 'sky')),
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean not null default true,
  sort integer not null default 0,
  created_at timestamptz not null default now(),
  check (ends_at is null or starts_at is null or ends_at > starts_at)
);
alter table public.font_banners enable row level security;
create policy "public read" on public.font_banners for select using (active or public.is_staff());
