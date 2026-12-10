-- ตั้งยอดเงินลูกค้า "เป็นยอดใหม่" (หลังบ้าน /admin/customers/[id] → API wallet.service adjust แบบ set_satang)
-- แอดมินกรอกยอดใหม่ช่องเดียว ระบบคำนวณส่วนต่างเอง (เพิ่ม/หัก) แล้วบันทึกประวัติผ่าน wallet_transactions
-- p_expected = ยอดที่แอดมินเห็นตอนเปิดหน้า → ถ้ายอดจริงเปลี่ยนไปแล้ว (ลูกค้าซื้อของ/แอดมินอื่นแก้) จะไม่ตั้งทับ
create or replace function public.wallet_set(
  p_user uuid, p_target bigint, p_expected bigint, p_reason text, p_note text default null, p_actor uuid default null
) returns bigint language plpgsql security definer set search_path = '' as $$
declare v_balance bigint;
begin
  if p_target < 0 then raise exception 'negative_balance'; end if;
  if p_reason not in ('adjust', 'refund') then raise exception 'bad_reason'; end if;
  select balance_satang into v_balance from public.profiles where id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;
  if v_balance <> p_expected then raise exception 'balance_changed'; end if;
  if p_target = v_balance then raise exception 'no_change'; end if;
  -- คืนเครดิตใช้ได้เฉพาะตอนเพิ่มเงิน
  if p_reason = 'refund' and p_target < v_balance then raise exception 'bad_reason'; end if;
  update public.profiles set balance_satang = p_target where id = p_user;
  insert into public.wallet_transactions (user_id, delta_satang, balance_after, reason, ref_id, note, actor_id)
  values (p_user, p_target - v_balance, p_target, p_reason, null, p_note, p_actor);
  return p_target;
end;
$$;

-- เรียกได้จาก API (service role) เท่านั้น
revoke execute on function public.wallet_set(uuid, bigint, bigint, text, text, uuid) from public, anon, authenticated;
