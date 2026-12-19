-- Telegram: แจ้งเตือนแบบฟีดร้าน (รูปแบบ [หัวข้อ] + บรรทัด ชื่อผู้ใช้/สินค้า/จำนวน/ราคา)
--   ต่อจาก queue_telegram (20261223000100_premium_phase3.sql) และ queue_line_order_telegram (20270105001100)
--   1) ขายแล้วทุกชนิด: แอปพรีเมียม/สินค้าทั่วไป · เติมเกม/มือถือ/บัตร · ฟอนต์ · พรีออเดอร์ · สมัครสมาชิก
--      + ออเดอร์มีปัญหาหลังจ่าย (ล้มเหลว/คืนเงิน/ยกเลิก) + พรีออเดอร์ส่งของแล้ว
--   2) เติมเงิน/สลิปรอตรวจ เปลี่ยนเป็นรูปแบบใหม่ (มีชื่อผู้ใช้ ช่องทาง รหัสอ้างอิง)
--   3) แอดมิน/พนักงานเข้าสู่ระบบ
--   4) ทีมงานแก้ข้อมูลหน้าเว็บ (อ่านจาก audit_logs · ไม่ส่งค่าข้างใน แค่ชื่อรายการ)
--   ระบบล่ม/กลับมาปกติ และอัปเดตเวอร์ชัน ส่งจากงาน monitor (src/modules/admin/system-monitor.ts)
--   ข้อความไม่มีค่าความลับ: ไม่ส่งอีเมล เบอร์ UID รหัสผ่าน หรือค่าที่ถูกแก้

-- ---------------------------------------------------------------------
-- 0) สวิตช์ใหม่ (เปิดไว้ก่อน · ต้องตรงกับ settingSchemas.telegram ใน settings.dto.ts)
-- ---------------------------------------------------------------------
update public.store_settings
   set value = '{"on_order_game":true,"on_order_font":true,"on_preorder":true,"on_order_issue":true,"on_staff_login":true,"on_site_change":true,"on_deploy":true}'::jsonb || value
 where key = 'telegram';

-- ---------------------------------------------------------------------
-- 1) ตัวช่วยจัดข้อความ
-- ---------------------------------------------------------------------
-- ชื่อผู้ใช้แบบในแชต: ชื่อที่แสดง(รหัส 8 ตัวแรก) → ค้นต่อในหลังบ้านได้
create function public.tg_who(p_user uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case when p_user is null then 'ไม่ระบุ'
              else coalesce((select nullif(display_name, '') from public.profiles where id = p_user), 'ไม่มีชื่อ')
                   || '(' || left(p_user::text, 8) || ')' end;
$$;

-- เวลาไทย 19/12/2026 10:43:34
create function public.tg_time(p_at timestamptz) returns text
language sql stable set search_path = '' as $$
  select to_char(p_at at time zone 'Asia/Bangkok', 'DD/MM/YYYY HH24:MI:SS');
$$;

-- ใส่คิวครั้งเดียวต่อ key (ทำซ้ำ/trigger ยิงซ้ำ = ไม่ส่งซ้ำ) · เช็กสวิตช์ enabled + on_<event> + chat_id
create function public.queue_telegram_once(p_event text, p_key text, p_text text) returns void
language sql security definer set search_path = '' as $$
  insert into public.outbox (kind, ref_id, payload)
  select 'telegram', md5(p_event || ':' || p_key)::uuid, jsonb_build_object('event', p_event, 'text', left(p_text, 3500))
    from public.store_settings
   where key = 'telegram'
     and coalesce((value ->> 'enabled')::boolean, false)
     and coalesce((value ->> ('on_' || p_event))::boolean, false)
     and coalesce(value ->> 'chat_id', '') <> ''
  on conflict (kind, ref_id) do nothing;
$$;

-- ข้อความ "ขายแล้ว" แบบเดิมใน mark_order_paid (เฉพาะแอปพรีเมียม) ย้ายมาใช้ฟีดออเดอร์ข้อ 2 แล้ว → ข้ามกันส่งซ้ำ
create or replace function public.queue_telegram(p_event text, p_text text) returns void
language plpgsql security definer set search_path = '' as $$
declare s jsonb;
begin
  if p_event = 'order_paid' then return; end if;
  select value into s from public.store_settings where key = 'telegram';
  if s is null or not coalesce((s ->> 'enabled')::boolean, false)
     or not coalesce((s ->> ('on_' || p_event))::boolean, false) then
    return;
  end if;
  insert into public.outbox (kind, ref_id, payload)
  values ('telegram', gen_random_uuid(), jsonb_build_object('event', p_event, 'text', left(p_text, 3500)));
end;
$$;

-- ---------------------------------------------------------------------
-- 2) ฟีดออเดอร์ (ทุกชนิดสินค้า)
--   constraint trigger แบบ deferred = ทำงานตอน commit → รายการสินค้า (order_items) ถูกใส่ครบแล้ว
--   อ่านสถานะล่าสุดของออเดอร์ทุกครั้ง + key ต่อเหตุการณ์ → ไม่ส่งซ้ำแม้สถานะเปลี่ยนหลายรอบใน transaction เดียว
--   ข้าม: ออเดอร์ทดสอบ · ออเดอร์ LINE (มีแจ้งของตัวเอง line_order_telegram)
-- ---------------------------------------------------------------------
create function public.order_telegram_feed() returns trigger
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

  -- 2.1 จ่ายแล้ว (ครั้งเดียวต่อออเดอร์)
  if o.status in ('paid', 'processing', 'delivered') then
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

    -- 2.2 พรีออเดอร์ส่งของแล้ว (ของเข้าทีหลัง → ข้อความ "จ่ายแล้ว" ถูกส่งไปใน transaction ก่อนหน้า)
    if v_pre and o.status = 'delivered' and exists (
      select 1 from public.outbox
       where kind = 'telegram' and ref_id = md5('preorder:paid:' || o.id)::uuid and created_at < now()
    ) then
      perform public.queue_telegram_once('preorder', 'done:' || o.id, '[พรีออเดอร์ส่งของแล้ว]' || v_body);
    end if;

  -- 2.3 จ่ายแล้วแต่ล้มเหลว/คืนเงิน/ยกเลิก (ยังไม่จ่าย = ไม่แจ้ง)
  elsif o.status in ('failed', 'refunded', 'cancelled') and o.paid_at is not null then
    v_head := case o.status when 'failed' then '[ออเดอร์ล้มเหลว]' when 'refunded' then '[คืนเงินแล้ว]' else '[ยกเลิกออเดอร์]' end;
    perform public.queue_telegram_once('order_issue', o.status || ':' || o.id,
      v_head || v_body || E'\nตรวจที่: หลังบ้าน → คำสั่งซื้อ');
  end if;
  return null;
end;
$$;

create constraint trigger orders_telegram_feed
  after insert or update of status on public.orders
  deferrable initially deferred
  for each row execute function public.order_telegram_feed();

-- ---------------------------------------------------------------------
-- 3) เติมเงิน (แทนฉบับ 20261224000000_telegram_tax_topup.sql)
-- ---------------------------------------------------------------------
create or replace function public.wallet_topup_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'pending' then
    perform public.queue_telegram('topup',
      '[สลิปรอตรวจ]'
      || E'\nชื่อผู้ใช้: ' || public.tg_who(new.user_id)
      || E'\nจำนวน: ' || public.baht(new.amount_satang) || ' บาท'
      || E'\nตรวจที่: หลังบ้าน → เติมเงิน');
  end if;
  return null;
end;
$$;

create or replace function public.wallet_credit_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_channel text;
begin
  if new.reason = 'topup' and new.delta_satang > 0 then
    -- ช่องทาง: ดูจากตารางต้นทางของ ref_id · ไม่ส่งหมายเหตุที่ทีมงานพิมพ์
    v_channel := case
      when new.ref_id is null then 'ทีมงานเติมให้'
      when exists (select 1 from public.wallet_topups where id = new.ref_id) then 'QRSlip (เช็คสลิปธนาคาร)'
      when lower(coalesce(new.note, '')) = 'promptpay' then 'PromptPay อัตโนมัติ'
      when lower(coalesce(new.note, '')) like 'truemoney%' then 'TrueMoney'
      when lower(coalesce(new.note, '')) = 'bank_transfer' then 'โอนธนาคาร'
      else 'ช่องทางอัตโนมัติ' end;
    perform public.queue_telegram('topup',
      '[เติมเงิน]'
      || E'\nชื่อผู้ใช้: ' || public.tg_who(new.user_id)
      || E'\nจำนวน: ' || public.baht(new.delta_satang) || ' บาท'
      || E'\nช่องทางการเติมเงิน: ' || v_channel
      || coalesce(E'\nรหัสอ้างอิง: ' || new.ref_id::text, ''));
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- 4) แอดมิน/พนักงานเข้าสู่ระบบ (Supabase อัปเดต auth.users.last_sign_in_at ทุกครั้งที่ล็อกอิน ไม่ใช่ตอนต่ออายุ token)
--   นับเฉพาะคนที่มีบทบาทหลังบ้าน (ไม่ใช่ customer / reseller)
-- ---------------------------------------------------------------------
create function public.staff_login_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_roles text;
begin
  if new.last_sign_in_at is null or new.last_sign_in_at is not distinct from old.last_sign_in_at then return new; end if;
  select string_agg(coalesce(r.name, ur.role_code), ', ' order by coalesce(r.rank, 99))
    into v_roles
    from public.user_roles ur left join public.roles r on r.code = ur.role_code
   where ur.user_id = new.id and ur.role_code not in ('customer', 'reseller');
  if v_roles is null then return new; end if;
  perform public.queue_telegram('staff_login',
    '[Login]'
    || E'\nมีแอดมินหรือพนักงานเข้าสู่ระบบ: ' || public.tg_who(new.id)
    || E'\nตำแหน่ง: ' || v_roles
    || E'\nเวลา: ' || public.tg_time(new.last_sign_in_at)
    || E'\nถ้าไม่ใช่คนในทีม ให้เปลี่ยนรหัสผ่านและถอดสิทธิ์ที่หลังบ้าน → ทีมงาน ทันที');
  return new;
end;
$$;

create trigger on_auth_user_staff_login after update of last_sign_in_at on auth.users
  for each row execute function public.staff_login_telegram();

-- ---------------------------------------------------------------------
-- 5) ทีมงานแก้ข้อมูลหน้าเว็บ (จาก audit_logs ที่ audit_row() เขียน)
--   เฉพาะที่มีคนทำ (actor_id) · คนเดียวกันแก้หมวดเดียวกันซ้ำภายใน 10 นาที = แจ้งครั้งเดียว
--   ส่งแค่ชื่อรายการ ไม่ส่งค่าที่แก้ (ค่าตั้งบางตัวเป็นข้อมูลส่วนตัว)
-- ---------------------------------------------------------------------
create function public.site_change_telegram() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_area text; v_name text; v_verb text;
begin
  if new.actor_id is null then return null; end if;
  v_area := case new.table_name
    when 'products' then 'สินค้า' when 'product_variants' then 'แพ็กเกจสินค้า' when 'categories' then 'หมวดหมู่'
    when 'promotions' then 'โปรโมชัน' when 'coupons' then 'คูปอง' when 'banners' then 'แบนเนอร์'
    when 'announcements' then 'ประกาศ' when 'site_sections' then 'ส่วนหน้าเว็บ' when 'store_settings' then 'ตั้งค่าร้าน'
    when 'site_updates' then 'อัปเดตหน้าร้าน' when 'help_articles' then 'คู่มือ' when 'faqs' then 'คำถามที่พบบ่อย'
    when 'user_roles' then 'สิทธิ์ทีมงาน' when 'role_permissions' then 'สิทธิ์ของตำแหน่ง' when 'membership_plans' then 'แพ็กเกจสมาชิก'
    else null end;
  if v_area is null then return null; end if;
  -- ไม่แจ้งตอนเปลี่ยนค่าตั้ง Telegram เอง/สถานะงานระบบ (กันวนและเสียงดัง)
  if new.table_name = 'store_settings' and new.record_id in ('telegram', 'telegram_bot_credentials', 'monitor_state') then return null; end if;
  v_verb := case new.action when 'insert' then 'เพิ่ม' when 'delete' then 'ลบ' else 'แก้ไข' end;
  v_name := case
    when new.table_name = 'store_settings' then new.record_id
    when new.table_name = 'user_roles' then public.tg_who(coalesce(new.after ->> 'user_id', new.before ->> 'user_id')::uuid)
                                            || ' · ' || coalesce(new.after ->> 'role_code', new.before ->> 'role_code')
    else coalesce(new.after ->> 'name', new.after ->> 'title', new.before ->> 'name', new.before ->> 'title', new.after ->> 'code', new.record_id) end;
  perform public.queue_telegram_once('site_change',
    new.actor_id || ':' || new.table_name || ':' || floor(extract(epoch from new.created_at) / 600)::bigint,
    '[อัปเดตเว็บ]'
    || E'\nโดย: ' || public.tg_who(new.actor_id)
    || E'\n' || v_verb || v_area || ': ' || left(coalesce(v_name, '-'), 120)
    || E'\nเวลา: ' || public.tg_time(new.created_at)
    || E'\n(แก้หมวดเดียวกันต่อเนื่องใน 10 นาที แจ้งครั้งเดียว)');
  return null;
end;
$$;

create trigger audit_logs_site_change_telegram after insert on public.audit_logs
  for each row execute function public.site_change_telegram();

-- ---------------------------------------------------------------------
-- สิทธิ์: ฟังก์ชันภายใน เรียกได้แค่ trigger/service role
-- ---------------------------------------------------------------------
revoke all on function public.tg_who(uuid), public.queue_telegram_once(text, text, text),
  public.order_telegram_feed(), public.staff_login_telegram(), public.site_change_telegram()
  from public, anon, authenticated;
grant execute on function public.queue_telegram_once(text, text, text) to service_role;
