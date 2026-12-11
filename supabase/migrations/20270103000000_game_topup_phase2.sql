-- เติมเกม wePAY ระยะ 2 (ROADMAP §2.5 · modules/game-topup/README.md)
--   1) งานเติมเกม/มือถือ/บัตรค้างตรวจ (status = review) → แจ้งทีม orders.manage ในเว็บ + Telegram (สวิตช์ on_game_review)
--   2) สวิตช์ Telegram ใหม่ on_game_review, on_wepay_balance (ยอด wePAY ต่ำ ← งาน cron wepay-balance ใน game-topup/wepay-balance.ts)
--   3) ค่าตั้ง game_topup.low_balance_baht (ยอด wePAY ต่ำกว่านี้ = แจ้งเตือน · 0 = ปิด)
--   4) game_topup_report(): รายงานยอดขาย/ต้นทุน/กำไร/คืนเงิน รายวัน (เวลาไทย) ← GET /admin/game-topup/report
-- ไม่ส่งข้อมูลลูกค้า (UID/เบอร์/รหัสบัตร) ไป Telegram ส่งแค่เลขคำสั่งซื้อ ชนิด และเหตุผลจากระบบ

-- ค่าตั้งเดิมที่บันทึกไว้แล้ว: เพิ่มช่องใหม่ (ถ้ายังไม่มี)
update public.store_settings
   set value = jsonb_build_object('on_game_review', true, 'on_wepay_balance', true) || value
 where key = 'telegram';
update public.store_settings
   set value = jsonb_build_object('low_balance_baht', 500) || value
 where key = 'game_topup';

-- งานเปลี่ยนเป็น "รอทีมงานตรวจ" → แจ้งเตือน (ครั้งเดียวต่อการเข้า review แต่ละรอบ)
create function public.game_review_alert() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_no text; v_kind text; v_label text; v_test boolean;
begin
  if new.status <> 'review' or (tg_op = 'UPDATE' and old.status = 'review') then
    return null;
  end if;
  select o.order_no, o.is_test, p.kind::text into v_no, v_test, v_kind
    from public.order_items i
    join public.orders o on o.id = i.order_id
    left join public.product_variants v on v.id = i.variant_id
    left join public.products p on p.id = v.product_id
   where i.id = new.order_item_id;
  v_label := case v_kind when 'mobile' then 'เติมเงินมือถือ' when 'card' then 'ซื้อบัตร' else 'เติมเกม' end;

  insert into public.notifications (user_id, type, title, body, link)
  select distinct ur.user_id, 'game_review',
         v_label || 'รอตรวจ: ' || coalesce(v_no, ''),
         left(coalesce(new.review_reason, 'ระบบยืนยันผลไม่ได้'), 200) || ' · กดลองใหม่/ยืนยัน/คืนเงินที่คิวเติมเกม',
         '/admin/game-delivery'
    from public.user_roles ur
    join public.role_permissions rp on rp.role_code = ur.role_code
   where rp.permission_code = 'orders.manage';

  -- คำสั่งซื้อทดสอบไม่ต้องรบกวน Telegram
  if not coalesce(v_test, false) then
    perform public.queue_telegram('game_review',
      '🎮 ' || v_label || 'รอตรวจ ' || coalesce(v_no, '') || ' · ' || left(coalesce(new.review_reason, 'ระบบยืนยันผลไม่ได้'), 200));
  end if;
  return null;
end;
$$;
create trigger game_delivery_jobs_review_alert after insert or update of status on public.game_delivery_jobs
  for each row execute function public.game_review_alert();
revoke execute on function public.game_review_alert() from public, anon, authenticated;

-- รายงานรายวัน (วันตามเวลาไทยของวันที่จ่ายเงิน) แยกชนิด game / mobile / card · ไม่นับคำสั่งซื้อทดสอบ
--   revenue_satang = ยอดที่ลูกค้าจ่ายจริงของรายการที่สำเร็จ (หักส่วนลดคูปองตามสัดส่วน แบบเดียวกับยอดคืนใน settle_game_delivery)
--   cost_satang    = ทุน wePAY ของรายการที่สำเร็จ (order_items.unit_cost_satang × จำนวน)
--   refunded_satang = เงินที่คืนเข้ากระเป๋าแล้ว · pending = ยังไม่จบ (queued/processing/review)
create function public.game_topup_report(p_from timestamptz, p_to timestamptz)
returns table (
  day date, kind text, succeeded integer, refunded integer, pending integer,
  revenue_satang bigint, cost_satang bigint, refunded_satang bigint
) language sql stable security definer set search_path = '' as $$
  select (o.paid_at at time zone 'Asia/Bangkok')::date as day,
         coalesce(p.kind::text, 'game') as kind,
         count(*) filter (where j.status = 'succeeded')::integer,
         count(*) filter (where j.status = 'refunded')::integer,
         count(*) filter (where j.status not in ('succeeded', 'refunded'))::integer,
         coalesce(sum(case when j.status = 'succeeded' then
           case when o.subtotal_satang > 0
                then round(i.unit_price_satang * i.quantity * o.amount_satang::numeric / o.subtotal_satang)
                else 0 end end), 0)::bigint,
         coalesce(sum(case when j.status = 'succeeded' then coalesce(i.unit_cost_satang, 0) * i.quantity end), 0)::bigint,
         coalesce(sum(case when j.status = 'refunded' then coalesce(j.refunded_satang, 0) end), 0)::bigint
    from public.game_delivery_jobs j
    join public.order_items i on i.id = j.order_item_id
    join public.orders o on o.id = i.order_id
    left join public.product_variants v on v.id = i.variant_id
    left join public.products p on p.id = v.product_id
   where o.paid_at >= p_from and o.paid_at < p_to and not o.is_test
   group by 1, 2
   order by 1 desc, 2;
$$;
revoke execute on function public.game_topup_report(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.game_topup_report(timestamptz, timestamptz) to service_role;
