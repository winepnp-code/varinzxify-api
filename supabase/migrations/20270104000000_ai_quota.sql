-- ผู้ช่วย AI (เลขา): เพดานการใช้โมเดลต่อบัญชีและต่อร้าน ต่อวัน (ROADMAP §5.1 · modules/secretary/secretary-quota.ts)
--   นับเฉพาะครั้งที่ส่งไปให้โมเดลจริง (Gemini / Ollama) ไม่นับคำตอบจากคู่มือร้าน
--   ไม่เก็บข้อความสนทนา เก็บแค่จำนวนครั้งต่อบัญชีต่อวัน (วันตามเวลาไทย)
create table public.ai_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  used integer not null default 0 check (used >= 0),
  primary key (user_id, day)
);
create index ai_usage_day on public.ai_usage(day);
alter table public.ai_usage enable row level security; -- ไม่มี policy = อ่านเขียนได้เฉพาะ service_role
grant select, insert, update, delete on public.ai_usage to service_role;

-- ขอใช้ 1 ครั้ง: 'ok' = ได้ (นับแล้ว) · 'user' = บัญชีนี้ครบโควตาวันนี้ · 'store' = ทั้งร้านครบโควตาวันนี้
--   ล็อกแบบ advisory ในธุรกรรม กันหลายคำขอพร้อมกันนับเกินเพดานร้าน
create function public.ai_quota_take(p_user uuid, p_user_limit integer, p_store_limit integer)
returns text language plpgsql security definer set search_path = '' as $$
declare v_day date := (now() at time zone 'Asia/Bangkok')::date; v_store integer; v_mine integer;
begin
  perform pg_advisory_xact_lock(hashtext('ai_quota'));
  delete from public.ai_usage where day < v_day - 90; -- เก็บสถิติย้อนหลังแค่ 90 วัน
  select coalesce(sum(used), 0) into v_store from public.ai_usage where day = v_day;
  if v_store >= p_store_limit then return 'store'; end if;
  select coalesce(max(used), 0) into v_mine from public.ai_usage where user_id = p_user and day = v_day;
  if v_mine >= p_user_limit then return 'user'; end if;
  insert into public.ai_usage (user_id, day, used) values (p_user, v_day, 1)
    on conflict (user_id, day) do update set used = public.ai_usage.used + 1;
  return 'ok';
end;
$$;

-- คืน 1 ครั้งเมื่อโมเดลตอบไม่ได้ (ล่ม/หมดเวลา) — ผู้ใช้ไม่เสียโควตาฟรี
create function public.ai_quota_release(p_user uuid)
returns void language sql security definer set search_path = '' as $$
  update public.ai_usage set used = greatest(used - 1, 0)
   where user_id = p_user and day = (now() at time zone 'Asia/Bangkok')::date;
$$;

-- ยอดใช้วันนี้: ของบัญชีนี้ และรวมทั้งร้าน
create function public.ai_quota_today(p_user uuid)
returns table (mine integer, store integer) language sql stable security definer set search_path = '' as $$
  select coalesce(sum(used) filter (where user_id = p_user), 0)::integer,
         coalesce(sum(used), 0)::integer
    from public.ai_usage where day = (now() at time zone 'Asia/Bangkok')::date;
$$;

revoke execute on function public.ai_quota_take(uuid, integer, integer) from public, anon, authenticated;
revoke execute on function public.ai_quota_release(uuid) from public, anon, authenticated;
revoke execute on function public.ai_quota_today(uuid) from public, anon, authenticated;
grant execute on function public.ai_quota_take(uuid, integer, integer) to service_role;
grant execute on function public.ai_quota_release(uuid) to service_role;
grant execute on function public.ai_quota_today(uuid) to service_role;
