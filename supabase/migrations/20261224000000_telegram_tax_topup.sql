-- Telegram: แจ้งร้านเพิ่ม 2 เรื่อง (ต่อจาก queue_telegram ใน 20261223000100_premium_phase3.sql)
--   1) tax_request — มีคำขอใบกำกับภาษีใหม่ / ลูกค้าแก้แล้วส่งกลับมารอตรวจ (modules/invoices)
--   2) topup — สลิปเติมเงินรอตรวจ + เงินเข้ากระเป๋าแล้ว (สลิปที่อนุมัติ หรือจ่ายผ่าน gateway)
-- ไม่ส่งข้อมูลส่วนตัวลูกค้า (เลขภาษี ที่อยู่ อีเมล) ไป Telegram ส่งแค่ยอดเงินและชนิด

-- ค่าตั้งเดิมที่บันทึกไว้แล้ว: เพิ่มสวิตช์ใหม่ (เปิดไว้ก่อน) ถ้ายังไม่มี
update public.store_settings
  set value = jsonb_build_object('on_tax_request', true, 'on_topup', true) || value
  where key = 'telegram';

-- คำขอใบกำกับภาษี: สร้างใหม่ หรือแก้แล้วกลับมารอตรวจ (needs_changes → pending)
create function public.tax_request_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and not (old.status = 'needs_changes' and new.status = 'pending') then
    return null;
  end if;
  perform public.queue_telegram('tax_request',
    case when tg_op = 'INSERT' then '🧾 คำขอใบกำกับภาษีใหม่' else '🧾 ลูกค้าแก้คำขอใบกำกับภาษีแล้ว รอตรวจ' end
    || ' · ฿' || public.baht(new.amount_satang)
    || ' · ' || case when new.buyer_type = 'company' then 'นิติบุคคล' else 'บุคคลธรรมดา' end);
  return null;
end;
$$;
create trigger tax_requests_telegram after insert or update of status on public.tax_requests
  for each row execute function public.tax_request_telegram();

-- สลิปเติมเงินใหม่ → รอแอดมินตรวจ
create function public.wallet_topup_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'pending' then
    perform public.queue_telegram('topup', '📥 สลิปเติมเงินรอตรวจ · ฿' || public.baht(new.amount_satang));
  end if;
  return null;
end;
$$;
create trigger wallet_topups_telegram after insert on public.wallet_topups
  for each row execute function public.wallet_topup_telegram();

-- เงินเข้ากระเป๋าแล้ว (ทุกช่องทาง ผ่าน wallet_apply reason = 'topup')
create function public.wallet_credit_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.reason = 'topup' and new.delta_satang > 0 then
    perform public.queue_telegram('topup', '💰 เติมเงินเข้าแล้ว · ฿' || public.baht(new.delta_satang));
  end if;
  return null;
end;
$$;
create trigger wallet_transactions_telegram after insert on public.wallet_transactions
  for each row execute function public.wallet_credit_telegram();

revoke execute on function public.tax_request_telegram() from public, anon, authenticated;
revoke execute on function public.wallet_topup_telegram() from public, anon, authenticated;
revoke execute on function public.wallet_credit_telegram() from public, anon, authenticated;
