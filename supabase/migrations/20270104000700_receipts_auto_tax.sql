insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 2097152, array['application/pdf'])
on conflict (id) do nothing;

update public.store_settings
set value = value || jsonb_build_object(
  'seller_name', 'บริษัท วารินซ์ซิฟาย จำกัด',
  'seller_address', '717/55 โครงการ The Eterno ถนนหทัยราษฎร์ แขวงบางชัน เขตคลองสามวา กรุงเทพมหานคร 10510'
)
where key = 'tax'
  and (
    value ->> 'seller_name' = '[ชื่อบริษัท/ร้าน]'
    or value ->> 'seller_address' = '[ที่อยู่ตามภ.พ.20]'
  );

create function public.issue_tax_request(p_request uuid, p_item_label text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_req public.tax_requests%rowtype;
  v_topup public.wallet_topups%rowtype;
  v_tax jsonb;
  v_year integer;
  v_no integer;
  v_rate numeric;
  v_vat bigint;
  v_id uuid;
  v_branch text;
  v_sum integer := 0;
  i integer;
begin
  select * into v_req from public.tax_requests where id = p_request for update;
  if not found then raise exception 'tax_request_not_found'; end if;
  if v_req.status <> 'pending' then raise exception 'tax_request_not_pending'; end if;

  select * into v_topup from public.wallet_topups where id = v_req.topup_id;
  if not found or v_topup.status <> 'approved' or v_topup.user_id <> v_req.user_id then
    raise exception 'tax_topup_invalid';
  end if;

  select value into v_tax from public.store_settings where key = 'tax';
  if v_tax is null or not coalesce((v_tax ->> 'vat_registered')::boolean, false) then
    raise exception 'invoice_disabled';
  end if;
  if v_topup.amount_satang < coalesce((v_tax ->> 'min_topup_satang')::bigint, 100000) then
    raise exception 'tax_amount_too_low';
  end if;
  if v_topup.created_at < now() - make_interval(days => coalesce((v_tax ->> 'request_days')::integer, 30)) then
    raise exception 'invoice_window_closed';
  end if;
  if coalesce(v_tax ->> 'seller_name', '') = ''
    or coalesce(v_tax ->> 'seller_address', '') = ''
    or coalesce(v_tax ->> 'seller_tax_id', '') !~ '^[0-9]{13}$' then
    raise exception 'invoice_seller_incomplete';
  end if;

  for i in 1..12 loop
    v_sum := v_sum + substr(v_tax ->> 'seller_tax_id', i, 1)::integer * (14 - i);
  end loop;
  if (11 - v_sum % 11) % 10 <> substr(v_tax ->> 'seller_tax_id', 13, 1)::integer then
    raise exception 'invoice_seller_tax_id_invalid';
  end if;

  v_rate := coalesce((v_tax ->> 'vat_rate')::numeric, 7);
  v_vat := round(v_topup.amount_satang * v_rate / (100 + v_rate));
  v_branch := case when v_req.branch_type = 'branch' then 'สาขาที่ ' || v_req.branch_no else 'สำนักงานใหญ่' end;

  v_year := extract(year from now() at time zone 'Asia/Bangkok')::integer;
  insert into public.invoice_sequences (year, last_no) values (v_year, 1)
  on conflict (year) do update set last_no = public.invoice_sequences.last_no + 1
  returning last_no into v_no;

  insert into public.tax_invoices (
    invoice_no, order_id, topup_id, request_id, user_id, buyer_type, buyer_name, buyer_tax_id,
    buyer_branch, buyer_address, buyer_phone, email, seller, lines,
    subtotal_satang, vat_rate, vat_satang, total_satang
  )
  values (
    coalesce(v_tax ->> 'prefix', 'INV') || v_year::text || '-' || lpad(v_no::text, 6, '0'),
    null, v_topup.id, v_req.id, v_req.user_id, v_req.buyer_type, v_req.buyer_name, v_req.buyer_tax_id,
    v_branch, v_req.buyer_address, v_req.phone, v_req.email,
    v_tax - 'vat_registered' - 'request_days' - 'prefix' - 'min_topup_satang',
    jsonb_build_array(jsonb_build_object('name', p_item_label, 'quantity', 1, 'unit_price_satang', v_topup.amount_satang)),
    v_topup.amount_satang - v_vat, v_rate, v_vat, v_topup.amount_satang
  )
  returning id into v_id;

  update public.tax_requests
  set status = 'approved', item = suggested_item, invoice_id = v_id,
      reviewed_by = null, reviewed_at = now(), updated_at = now()
  where id = p_request;
  return v_id;
end;
$$;

revoke execute on function public.issue_tax_request(uuid, text) from public, anon, authenticated;
grant execute on function public.issue_tax_request(uuid, text) to service_role;
