-- หน้าแก้ฟอนต์ บันทึกรายละเอียดและสมาชิกเป็นธุรกรรมเดียว รักษาไฟล์ ราคา และใบอนุญาตเดิม
create function public.save_font_details(p_product uuid, p_details jsonb, p_members uuid[])
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  d public.font_details;
begin
  d := jsonb_populate_record(null::public.font_details, p_details);

  -- ล็อกตามลำดับเดียวกัน กรณีสองคนกำลังแก้ชุดเดียวกันหรือเปลี่ยนสมาชิกเป็นชุดพร้อมกัน
  perform id from public.products
   where id = p_product or id = any(p_members)
   order by id for update;
  if not exists (select 1 from public.products where id = p_product and kind = 'font') then
    return 'not_font';
  end if;

  if d.is_bundle then
    if coalesce(cardinality(p_members), 0) not between 1 and 100 or
       (select count(*) from public.products p
          left join public.font_details fd on fd.product_id = p.id
         where p.id = any(p_members) and p.id <> p_product and p.kind = 'font'
           and p.status <> 'archived' and not coalesce(fd.is_bundle, false)) <> cardinality(p_members)
    then
      return 'invalid_members';
    end if;
    if exists (
      select 1 from public.font_bundle_items bi
        join public.products parent on parent.id = bi.bundle_id
       where bi.font_id = p_product and parent.status <> 'archived'
    ) then
      return 'in_bundle';
    end if;
  end if;

  insert into public.font_details (
    product_id, file_format, compatible_apps, tags, sample_text, file_name,
    is_bundle, featured, bestseller, updated_at
  ) values (
    p_product, d.file_format, d.compatible_apps, d.tags, d.sample_text, d.file_name,
    d.is_bundle, d.featured, d.bestseller, now()
  )
  on conflict (product_id) do update set
    file_format = excluded.file_format, compatible_apps = excluded.compatible_apps,
    tags = excluded.tags, sample_text = excluded.sample_text, file_name = excluded.file_name,
    is_bundle = excluded.is_bundle, featured = excluded.featured,
    bestseller = excluded.bestseller, updated_at = excluded.updated_at;

  delete from public.font_bundle_items
   where bundle_id = p_product and (not d.is_bundle or not (font_id = any(p_members)));
  if d.is_bundle then
    insert into public.font_bundle_items (bundle_id, font_id, sort)
      select p_product, member_id, position_in_set - 1
        from unnest(p_members) with ordinality as members(member_id, position_in_set)
    on conflict (bundle_id, font_id) do update set sort = excluded.sort;
  end if;
  return 'ok';
end;
$$;

revoke all on function public.save_font_details(uuid, jsonb, uuid[]) from public, anon, authenticated;
grant execute on function public.save_font_details(uuid, jsonb, uuid[]) to service_role;

-- สรุปก่อนส่งไปหน้าสต๊อก เพื่อไม่ให้จำนวนสมาชิกถูกตัดตามขนาดหน้าผลลัพธ์ของ PostgREST
create function public.font_bundle_stock(p_bundles uuid[])
returns table(bundle_id uuid, member_count integer, missing_file boolean)
language sql stable security invoker
set search_path = ''
as $$
  select bi.bundle_id, count(*)::integer, bool_or(nullif(fd.file_path, '') is null)
    from public.font_bundle_items bi
    join public.products p on p.id = bi.font_id and p.kind = 'font' and p.status <> 'archived'
    left join public.font_details fd on fd.product_id = p.id
   where bi.bundle_id = any(p_bundles) and not coalesce(fd.is_bundle, false)
   group by bi.bundle_id
$$;

revoke all on function public.font_bundle_stock(uuid[]) from public, anon, authenticated;
grant execute on function public.font_bundle_stock(uuid[]) to service_role;
