-- ตัวจำกัดความถี่สำรองในฐานข้อมูล ใช้เมื่อไม่มี Redis (REDIS_URL ว่าง/ล่ม)
-- เรียกจาก: varinzxify-api/src/common/guards/rate-limit.guard.ts → dbRateLimit() → rpc rate_limit_hit
-- ใช้เฉพาะ bucket auth (เข้าสู่ระบบด้วยชื่อผู้ใช้ · เปลี่ยนรหัสผ่าน · ลบบัญชี) เพื่อไม่ให้ทุกคำขอต้องเขียนฐานข้อมูล
-- เดิม production ที่ไม่มี Redis จะตอบ 429 ทุกครั้ง (fail-closed) ทำให้เข้าสู่ระบบด้วยชื่อผู้ใช้ไม่ได้เลย

create table if not exists public.rate_limit_hits (
  id bigint generated always as identity primary key,
  key text not null,
  hit_at timestamptz not null default now()
);
create index if not exists rate_limit_hits_key_idx on public.rate_limit_hits (key, hit_at);

-- ข้อมูลภายในของ API เท่านั้น: ลูกค้าอ่าน/เขียนไม่ได้
alter table public.rate_limit_hits enable row level security;
revoke all on public.rate_limit_hits from anon, authenticated;

-- บันทึก 1 ครั้งแล้วตอบว่ายังอยู่ในโควตาไหม (sliding window เหมือนฝั่ง Redis)
create or replace function public.rate_limit_hit(p_key text, p_limit int, p_window_seconds int)
returns table (allowed boolean, hits int, retry_after_seconds int)
language plpgsql security definer set search_path = '' as $$
declare
  v_window interval := make_interval(secs => p_window_seconds);
  v_count int;
  v_oldest timestamptz;
begin
  -- ล็อกต่อ key กันคำขอพร้อมกันนับพลาด
  perform pg_advisory_xact_lock(hashtext('rate_limit:' || p_key));
  delete from public.rate_limit_hits where key = p_key and hit_at < now() - v_window;
  insert into public.rate_limit_hits (key) values (p_key);
  select count(*)::int, min(hit_at) into v_count, v_oldest
    from public.rate_limit_hits where key = p_key;
  -- เก็บกวาดแถวเก่าของ key อื่นเป็นครั้งคราว (ไม่ต้องมี cron แยก)
  if random() < 0.02 then
    delete from public.rate_limit_hits where hit_at < now() - interval '1 day';
  end if;
  return query select
    v_count <= p_limit,
    v_count,
    greatest(1, ceil(extract(epoch from (v_oldest + v_window - now()))))::int;
end;
$$;

revoke execute on function public.rate_limit_hit(text, int, int) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, int, int) to service_role;
