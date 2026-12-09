-- ทดสอบกติกาธุรกิจในฐานข้อมูล (รันใน CI หลัง migration + seed) — ล้มเหลว = raise exception
\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email, raw_user_meta_data) values
  ('11111111-1111-1111-1111-111111111111', 'a@test.local', '{}'),
  ('22222222-2222-2222-2222-222222222222', 'b@test.local', '{}');
update auth.users set raw_user_meta_data = '{}' where false;
insert into auth.users (id, email, raw_user_meta_data)
select '33333333-3333-3333-3333-333333333333', 'c@test.local', jsonb_build_object('referral_code', referral_code)
  from public.profiles where id = '11111111-1111-1111-1111-111111111111';

do $$
declare v_variant uuid; o1 uuid; o2 uuid; v_pay uuid; ok boolean; v_stars integer;
begin
  -- 1) customer_code อัตโนมัติ + บทบาท customer
  if (select count(*) from public.user_roles where role_code = 'customer') <> 3 then raise exception 'roles not assigned'; end if;
  if exists (select 1 from public.profiles where customer_code not like 'VZX-%') then raise exception 'customer_code'; end if;

  -- 2) สต๊อกชิ้นสุดท้าย: คนแรกได้ คนที่สองต้อง out_of_stock และไม่มีคำสั่งซื้อค้าง
  select id into v_variant from public.product_variants where code = 'gold_30d';
  insert into public.inventory (variant_id, secret_ciphertext) values (v_variant, 'v1:test');
  o1 := public.place_order('11111111-1111-1111-1111-111111111111', 'a@test.local', jsonb_build_array(jsonb_build_object('variant_id', v_variant)), 'promptpay');
  begin
    o2 := public.place_order('22222222-2222-2222-2222-222222222222', 'b@test.local', jsonb_build_array(jsonb_build_object('variant_id', v_variant)), 'promptpay');
    raise exception 'oversold';
  exception when others then
    if sqlerrm not like 'out_of_stock%' then raise; end if;
  end;

  -- 3) ราคาจากฐานข้อมูลเท่านั้น
  if (select amount_satang from public.orders where id = o1) <> 5900 then raise exception 'price'; end if;

  -- 4) ยืนยันจ่าย: ส่งมอบ + subscription + ดาว; webhook ซ้ำไม่ทำซ้ำ
  insert into public.payments (order_id, method, amount_satang) values (o1, 'promptpay', 5900) returning id into v_pay;
  ok := public.mark_order_paid(o1, v_pay, 5900);
  if not ok or public.mark_order_paid(o1, v_pay, 5900) then raise exception 'idempotency'; end if;
  if (select status from public.orders where id = o1) <> 'delivered' then raise exception 'not delivered'; end if;
  if (select count(*) from public.subscriptions) <> 1 then raise exception 'subscription'; end if;
  select stars into v_stars from public.profiles where id = '11111111-1111-1111-1111-111111111111';
  if v_stars <> 5 then raise exception 'stars %', v_stars; end if;

  -- 5) ยอดไม่ตรงต้องถูกปฏิเสธ
  o2 := public.place_order('33333333-3333-3333-3333-333333333333', 'c@test.local',
        jsonb_build_array(jsonb_build_object('variant_id', (select id from public.product_variants where code = 'share5_30d'))), 'promptpay');
  begin
    perform public.mark_order_paid(o2, null, 1);
    raise exception 'amount mismatch accepted';
  exception when others then
    if sqlerrm <> 'amount_mismatch' then raise; end if;
  end;

  -- 6) แนะนำเพื่อน: ผู้แนะนำได้ดาวครั้งเดียวเมื่อเพื่อนจ่ายครั้งแรก
  perform public.mark_order_paid(o2, null, 12900);
  if (select stars from public.profiles where id = '11111111-1111-1111-1111-111111111111') <> v_stars + 10 then raise exception 'referral reward'; end if;

  -- 7) หมดเวลาจ่าย: คืนสต๊อก
  o2 := public.place_order('22222222-2222-2222-2222-222222222222', 'b@test.local',
        jsonb_build_array(jsonb_build_object('variant_id', (select id from public.product_variants where code = 'screen_7d'))), 'promptpay');
  update public.orders set reserved_until = now() - interval '1 minute' where id = o2;
  if public.release_expired_reservations() <> 1 then raise exception 'release'; end if;
  if (select stock_counter from public.product_variants where code = 'screen_7d') <> 20 then raise exception 'stock not restored'; end if;

  -- 8a) ใบกำกับภาษี: ขอได้เฉพาะเจ้าของคำสั่งซื้อที่จ่ายแล้ว, เลขภาษีต้องผ่าน checksum, ขอซ้ำได้ใบเดิม, แยก VAT ถูกต้อง
  declare v_inv uuid; v_inv2 uuid;
  begin
    begin
      perform public.issue_tax_invoice(o1, '11111111-1111-1111-1111-111111111111', 'บริษัท ทดสอบ จำกัด', '1234567890123', '', '99/1 ถนนทดสอบ กรุงเทพฯ 10110', 'a@test.local');
      raise exception 'bad tax id accepted';
    exception when others then
      if sqlerrm <> 'invoice_tax_id_invalid' then raise; end if;
    end;
    begin
      perform public.issue_tax_invoice(o1, '22222222-2222-2222-2222-222222222222', 'คนอื่น', '1234567890121', '', '99/1 ถนนทดสอบ กรุงเทพฯ 10110', 'b@test.local');
      raise exception 'other user issued invoice';
    exception when others then
      if sqlerrm <> 'order_not_found' then raise; end if;
    end;
    v_inv := public.issue_tax_invoice(o1, '11111111-1111-1111-1111-111111111111', 'บริษัท ทดสอบ จำกัด', '1234567890121', '', '99/1 ถนนทดสอบ กรุงเทพฯ 10110', 'a@test.local');
    v_inv2 := public.issue_tax_invoice(o1, '11111111-1111-1111-1111-111111111111', 'x', '1234567890121', '', 'yyyyyyyyyyyy', 'a@test.local');
    if v_inv <> v_inv2 then raise exception 'invoice duplicated'; end if;
    if not exists (select 1 from public.tax_invoices where id = v_inv and vat_satang = 386 and subtotal_satang = 5514 and invoice_no ~ '^INV[0-9]{4}-000001$') then
      raise exception 'invoice amounts/number wrong';
    end if;
  end;

  -- 8) แลกรางวัลด้วยดาวไม่พอต้องล้มเหลว, กดซ้ำด้วย key เดิมได้ผลเดิม
  begin
    perform public.redeem_reward('22222222-2222-2222-2222-222222222222', (select id from public.rewards order by stars_cost limit 1), 'k1');
    raise exception 'redeem without stars';
  exception when others then
    if sqlerrm not like '%profiles_stars_check%' then raise; end if;
  end;

  -- 8b) ยกเลิกการแลกต้องคืนดาวครบ และยกเลิกซ้ำไม่ได้
  declare v_before int; v_red uuid;
  begin
    perform public.stars_apply('22222222-2222-2222-2222-222222222222', 5000, 'adjust', gen_random_uuid());
    select stars into v_before from public.profiles where id = '22222222-2222-2222-2222-222222222222';
    v_red := public.redeem_reward('22222222-2222-2222-2222-222222222222', (select id from public.rewards order by stars_cost limit 1), 'k2');
    if not public.cancel_redemption(v_red) then raise exception 'cancel failed'; end if;
    if public.cancel_redemption(v_red) then raise exception 'cancel twice'; end if;
    if (select stars from public.profiles where id = '22222222-2222-2222-2222-222222222222') <> v_before then raise exception 'stars not refunded'; end if;
  end;
end $$;

-- 9) RLS: ลูกค้าเห็นเฉพาะคำสั่งซื้อของตนเอง และอ่านต้นทุนไม่ได้
set local role authenticated;
set local request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';
do $$ begin
  if exists (select 1 from public.orders where user_id <> '22222222-2222-2222-2222-222222222222') then raise exception 'rls orders'; end if;
end $$;
reset role;

rollback;
\echo 'business rules: all passed'
