alter table public.line_sticker_catalog add column linked_catalog boolean not null default false;

-- เก็บเครื่องหมายว่าสินค้าอ้างอิงแคตตาล็อก Nethinat ในธุรกรรมเดียวกับการบันทึก
create function public.save_line_sticker_source(p_code text, p_name text, p_coins integer, p_image text, p_active boolean, p_linked boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.save_line_sticker(p_code, p_name, p_coins, p_image, p_active);
  update public.line_sticker_catalog set linked_catalog = p_linked where product_code = p_code;
end;
$$;

revoke all on function public.save_line_sticker_source(text,text,integer,text,boolean,boolean) from public, anon, authenticated;
grant execute on function public.save_line_sticker_source(text,text,integer,text,boolean,boolean) to service_role;
