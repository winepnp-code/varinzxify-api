-- กันร้านปิดประเภทสิทธิ์หลัง API ตรวจตะกร้า แต่ก่อน place_order บันทึกรายการ
-- ล็อกแถวสิทธิ์จนจบธุรกรรม ไม่แก้แพ็กเกจหรือใบอนุญาตที่ซื้อไปแล้ว
create function public.check_order_font_tier() returns trigger
language plpgsql set search_path = '' as $$
declare
  tier_active boolean;
begin
  select t.active into tier_active
    from public.product_variants v
    join public.products p on p.id = v.product_id and p.kind = 'font'
    join public.font_license_tiers t on t.code = v.code
   where v.id = new.variant_id
     for share of t;
  -- รหัสที่ไม่ได้ผูกกับประเภทสิทธิ์ยังใช้ส่งฟอนต์ทางอีเมลได้ตามเดิม
  if tier_active is false then
    raise exception 'variant_unavailable:%', new.variant_id;
  end if;
  return new;
end;
$$;

revoke all on function public.check_order_font_tier() from public, anon, authenticated;
create trigger order_items_check_font_tier before insert on public.order_items
  for each row execute function public.check_order_font_tier();
