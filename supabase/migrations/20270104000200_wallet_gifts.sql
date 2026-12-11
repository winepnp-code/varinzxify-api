alter table public.wallet_topups
  alter column storage_path drop not null,
  add column gift_hash text unique,
  add column gift_link_enc text,
  add constraint wallet_topups_source_check check (
    (storage_path is not null and gift_hash is null and gift_link_enc is null)
    or (storage_path is null and gift_hash is not null and (status <> 'pending' or gift_link_enc is not null))
  );

create function public.clear_reviewed_wallet_gift() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.gift_link_enc := null;
  return new;
end;
$$;

create trigger clear_reviewed_wallet_gift before update of status on public.wallet_topups
for each row when (new.status <> 'pending' and old.gift_link_enc is not null)
execute function public.clear_reviewed_wallet_gift();

create or replace function public.retention_slips(p_days integer, p_limit integer)
returns table (kind text, id uuid, path text)
language sql stable security definer set search_path = '' as $$
  select * from (
    select 'payment'::text, s.id, s.storage_path
    from public.payment_slips s
    where s.status <> 'pending' and s.file_deleted_at is null
      and s.created_at < now() - make_interval(days => greatest(p_days, 30))
    union all
    select 'topup'::text, w.id, w.storage_path
    from public.wallet_topups w
    where w.storage_path is not null and w.status <> 'pending' and w.file_deleted_at is null
      and w.created_at < now() - make_interval(days => greatest(p_days, 30))
      and not exists (
        select 1 from public.tax_requests t
        where t.topup_id = w.id and t.status not in ('rejected', 'cancelled')
      )
  ) x
  limit greatest(least(p_limit, 1000), 0);
$$;
