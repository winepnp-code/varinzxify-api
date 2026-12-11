-- A retry or concurrent checkout can expose only one FeelFreePay QR per order.
create unique index if not exists payments_feelfreepay_order_idx on public.payments (order_id)
  where provider = 'feelfreepay';

create or replace function public.settle_feelfreepay(p_order uuid, p_payment uuid, p_amount bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_status public.order_status;
begin
  select status into v_status from public.orders where id = p_order for update;
  if not found or v_status not in ('pending', 'expired') then return false; end if;
  if not exists (
    select 1 from public.payments where id = p_payment and order_id = p_order
      and provider = 'feelfreepay' and amount_satang = p_amount and status in ('pending', 'expired')
  ) then return false; end if;
  if v_status = 'expired' then
    return public.revive_and_mark_paid(p_order, p_payment, p_amount);
  end if;
  return public.mark_order_paid(p_order, p_payment, p_amount);
end;
$$;

revoke all on function public.settle_feelfreepay(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function public.settle_feelfreepay(uuid, uuid, bigint) to service_role;
