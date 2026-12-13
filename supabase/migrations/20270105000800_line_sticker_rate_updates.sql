alter table public.line_sticker_rates
  add column previous_cost_satang bigint,
  add column cost_changed_at timestamptz,
  add column pending_retail_satang integer,
  add column pending_reseller_satang integer,
  add constraint line_sticker_pending_price_pair check (
    (pending_retail_satang is null and pending_reseller_satang is null) or
    (pending_retail_satang is not null and pending_reseller_satang is not null
      and pending_reseller_satang > 0 and pending_retail_satang >= pending_reseller_satang)
  );

create or replace function public.sync_line_sticker_costs(p_rates jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('line-sticker-costs'));
  update public.line_sticker_rates set previous_cost_satang = cost_satang, cost_satang = null, cost_changed_at = now()
  where cost_satang is not null and not exists (
    select from jsonb_to_recordset(p_rates) as src(coins integer, cost_satang bigint) where src.coins = line_sticker_rates.coins
  );

  insert into public.line_sticker_rates (coins, cost_satang, checked_at)
  select src.coins, src.cost_satang, now() from jsonb_to_recordset(p_rates) as src(coins integer, cost_satang bigint)
  on conflict (coins) do update set
    previous_cost_satang = case when line_sticker_rates.cost_satang is distinct from excluded.cost_satang
      then coalesce(line_sticker_rates.cost_satang, line_sticker_rates.previous_cost_satang) else line_sticker_rates.previous_cost_satang end,
    cost_changed_at = case when line_sticker_rates.cost_satang is distinct from excluded.cost_satang
      then now() else line_sticker_rates.cost_changed_at end,
    cost_satang = excluded.cost_satang, checked_at = excluded.checked_at;

  update public.line_sticker_rates set
    retail_markup_satang = pending_retail_satang - cost_satang,
    reseller_markup_satang = pending_reseller_satang - cost_satang,
    pending_retail_satang = null, pending_reseller_satang = null
  where pending_reseller_satang >= cost_satang and pending_retail_satang - cost_satang <= 100000;
end;
$$;
