-- แก้ฟีด Telegram (ต่อจาก 20270107000000_telegram_alert_feed.sql) — เจอตอนทดสอบเดโม
--   1) [อัปเดตเว็บ] จาก trigger บน audit_logs ไม่เคยทำงาน: API เขียนด้วย service role → actor_id เป็น null เสมอ
--      ย้ายไปแจ้งจาก API (common/router/router.ts → shared/notify/site-change.ts) แล้วลบ trigger นี้ทิ้ง
--   2) API เรียก tg_who() เพื่อใส่ชื่อทีมงานในข้อความ → ให้สิทธิ์ service_role
--   3) [พรีออเดอร์ส่งของแล้ว] เดิมดูว่ามีแถว "จ่ายแล้ว" ในคิว outbox จาก transaction ก่อน
--      แต่งานลบประวัติ (retention) ลบแถวคิวที่ส่งแล้วหลัง 7+ วัน → พรีออเดอร์ที่รอนานจะไม่ได้แจ้ง
--      เปลี่ยนเป็นดู orders.paid_at < now() (จ่ายใน transaction ก่อนหน้า) แทน
--   4) "ขายแล้ว" แจ้งซ้ำได้ ถ้าสถานะเปลี่ยนหลังงาน retention ลบแถวคิวเดิม (key กันซ้ำหายไป)
--      → แจ้ง "ขายแล้ว" เฉพาะ transaction ที่จ่ายจริง (paid_at = now())

drop trigger if exists audit_logs_site_change_telegram on public.audit_logs;
drop function if exists public.site_change_telegram();

grant execute on function public.tg_who(uuid) to service_role;

create or replace function public.order_telegram_feed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  o record;
  v_items text; v_count integer; v_qty integer;
  v_kind text; v_premium boolean; v_pre boolean; v_waiting boolean;
  v_event text; v_head text; v_status text; v_pay text; v_body text;
begin
  select * into o from public.orders where id = new.id;
  if not found or o.is_test then return null; end if;
  if exists (select 1 from public.line_sticker_deliveries where order_id = o.id) then return null; end if;

  select string_agg(
           coalesce(nullif(concat_ws(' · ', i.snapshot ->> 'product_name', i.snapshot ->> 'variant_name'), ''), p.name || ' · ' || v.name)
             || case when i.quantity > 1 then ' ×' || i.quantity else '' end,
           E'\n• ' order by p.name),
         count(*), coalesce(sum(i.quantity), 0),
         -- ชนิดหลักของออเดอร์: เกม > มือถือ > บัตร > ฟอนต์ > แอป
         (array_agg(p.kind::text order by case p.kind::text when 'game' then 1 when 'mobile' then 2 when 'card' then 3 when 'font' then 4 else 5 end))[1],
         coalesce(bool_or(v.form_template_id is not null), false),
         coalesce(bool_or(v.sale_type = 'preorder'), false),
         coalesce(bool_or(i.delivery_note = 'paid_no_stock' and i.delivered_at is null), false)
    into v_items, v_count, v_qty, v_kind, v_premium, v_pre, v_waiting
    from public.order_items i
    join public.product_variants v on v.id = i.variant_id
    join public.products p on p.id = v.product_id
   where i.order_id = o.id;

  if v_count = 0 and o.kind = 'membership' then
    select name, 1, 1 into v_items, v_count, v_qty from public.membership_plans where id = o.membership_plan_id;
  end if;
  if coalesce(v_count, 0) = 0 then return null; end if;

  v_pay := case o.payment_method::text
             when 'wallet' then 'ยอดเงินในเว็บ' when 'promptpay' then 'PromptPay' when 'truemoney' then 'TrueMoney'
             when 'bank_transfer' then 'โอนธนาคาร' when 'card' then 'บัตรเครดิต' when 'merchant_credit' then 'เครดิตพาร์ทเนอร์'
             else o.payment_method::text end;
  v_body := E'\nออเดอร์: ' || o.order_no
         || E'\nชื่อผู้ใช้: ' || public.tg_who(o.user_id)
         || E'\nสินค้า: ' || case when v_count > 1 then E'\n• ' else '' end || v_items
         || E'\nจำนวน: ' || v_qty
         || E'\nราคา: ' || public.baht(o.amount_satang) || ' บาท';

  -- 2.1 จ่ายแล้ว: แจ้งเฉพาะ transaction ที่จ่ายจริง (paid_at = now()) — ถ้าดูแค่สถานะ
  --     สถานะเปลี่ยนทีหลังหลังงาน retention ลบแถวคิวเดิม (key กันซ้ำหายไป) จะแจ้ง "ขายแล้ว" ซ้ำ
  if o.status in ('paid', 'processing', 'delivered') and coalesce(o.paid_at, now()) >= now() then
    v_event := case when v_pre then 'preorder'
                    when o.kind = 'membership' then 'order_paid'
                    when v_kind in ('game', 'mobile', 'card') then 'order_game'
                    when v_kind = 'font' then 'order_font'
                    else 'order_paid' end;
    v_head := case when v_pre then '[พรีออเดอร์ใหม่]'
                   when o.kind = 'membership' then '[สมัครสมาชิก]'
                   when v_kind = 'game' then '[เติมเกม]'
                   when v_kind = 'mobile' then '[เติมเงินมือถือ]'
                   when v_kind = 'card' then '[บัตรเงินสด/บัตรเกม]'
                   when v_kind = 'font' then '[ซื้อฟอนต์]'
                   when v_premium then '[แอปพรีเมียม]'
                   else '[สั่งซื้อสินค้า]' end;
    v_status := case when v_waiting then 'รอของเข้า (เข้าคิวตามเวลาจ่าย)'
                     when o.status = 'delivered' then 'ส่งมอบแล้ว'
                     else 'กำลังดำเนินการ' end;
    perform public.queue_telegram_once(v_event, 'paid:' || o.id,
      v_head || v_body || E'\nชำระด้วย: ' || v_pay || E'\nสถานะ: ' || v_status);

  -- 2.2 พรีออเดอร์ส่งของแล้ว (ของเข้าทีหลัง = จ่ายใน transaction ก่อนหน้า paid_at < now())
  elsif v_pre and o.status = 'delivered' and o.paid_at < now() then
    perform public.queue_telegram_once('preorder', 'done:' || o.id, '[พรีออเดอร์ส่งของแล้ว]' || v_body);

  -- 2.3 จ่ายแล้วแต่ล้มเหลว/คืนเงิน/ยกเลิก (ยังไม่จ่าย = ไม่แจ้ง)
  elsif o.status in ('failed', 'refunded', 'cancelled') and o.paid_at is not null then
    v_head := case o.status when 'failed' then '[ออเดอร์ล้มเหลว]' when 'refunded' then '[คืนเงินแล้ว]' else '[ยกเลิกออเดอร์]' end;
    perform public.queue_telegram_once('order_issue', o.status || ':' || o.id,
      v_head || v_body || E'\nตรวจที่: หลังบ้าน → คำสั่งซื้อ');
  end if;
  return null;
end;
$$;
