create function public.confirm_font_email_sent(p_item uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_order public.orders%rowtype; v_item public.order_items%rowtype;
begin
  select o.* into v_order from public.orders o join public.order_items i on i.order_id = o.id
    where i.id = p_item for update of o;
  if not found then return false; end if;
  select i.* into v_item from public.order_items i
    join public.product_variants v on v.id = i.variant_id join public.products p on p.id = v.product_id
    where i.id = p_item and p.kind = 'font' for update of i;
  if not found then return false; end if;
  if v_item.delivered_at is not null then return v_item.delivery_note = 'font_email_sent'; end if;
  if v_order.paid_at is null or v_order.status not in ('paid', 'processing') or v_item.delivery_mode_snapshot is distinct from 'manual'
    then return false; end if;
  update public.order_items set delivered_at = now(), delivery_note = 'font_email_sent' where id = p_item;
  if not exists (select from public.order_items where order_id = v_order.id and delivered_at is null) then
    update public.orders set status = 'delivered', delivered_at = now() where id = v_order.id;
  end if;
  if v_order.user_id is not null then
    insert into public.notifications(user_id, type, title, link)
      values (v_order.user_id, 'order', 'ร้านส่งฟอนต์ไปทางอีเมลแล้ว', '/account/orders/' || v_order.id);
  end if;
  return true;
end;
$$;
revoke all on function public.confirm_font_email_sent(uuid) from public, anon, authenticated;
grant execute on function public.confirm_font_email_sent(uuid) to service_role;
