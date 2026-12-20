-- =====================================================================
-- ราคากลางต่อประเภทใบอนุญาต: ตั้งครั้งเดียวที่ "ประเภทใบอนุญาตฟอนต์" แล้วทุกฟอนต์ใช้ตาม
--   font_license_tiers.default_price_satang / default_original_satang = ราคาขาย / ราคาเต็ม (ว่าง = ยังไม่ตั้ง)
--   font_details.custom_prices = ฟอนต์นี้ตั้งราคาเอง (เช่น ชุดฟอนต์) → แก้ราคากลางแล้วไม่เปลี่ยนตาม
-- แก้ราคากลางแล้ว API อัปเดตแพ็กเกจของทุกฟอนต์ที่ใช้ราคากลางให้เอง
-- ← API fonts/font.prices.ts (syncTierPrices) · หน้าเว็บ components/features/admin/font-manager.tsx
-- =====================================================================
alter table public.font_license_tiers
  add column if not exists default_price_satang bigint
    check (default_price_satang is null or default_price_satang > 0),
  add column if not exists default_original_satang bigint
    check (default_original_satang is null or default_original_satang > 0);

alter table public.font_details
  add column if not exists custom_prices boolean not null default false;

-- ชุดฟอนต์ที่มีอยู่แล้ว ราคาต่างจากฟอนต์เดี่ยว → ตั้งราคาเองต่อไป (ไม่ให้ราคากลางทับ)
update public.font_details set custom_prices = true where is_bundle;
