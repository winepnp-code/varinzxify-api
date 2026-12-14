-- บันทึกผลตรวจและแจ้งผู้ดูแลในธุรกรรมเดียว เพื่อกัน cron ซ้อนกันส่งซ้ำ
create function public.save_monitor_result(
  p_previous jsonb,
  p_state jsonb,
  p_message text
) returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
declare
  current_state jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('varinzxify:monitor_state')::bigint);
  select value into current_state from public.store_settings where key = 'monitor_state';
  if current_state is distinct from p_previous then
    return false;
  end if;

  insert into public.store_settings (key, value, is_public)
  values ('monitor_state', p_state, false)
  on conflict (key) do update set value = excluded.value, is_public = false;

  if p_message is not null then
    insert into public.notifications (user_id, type, title, body, link)
    select distinct roles.user_id, 'system_monitor', split_part(p_message, E'\n', 1),
      nullif(substr(p_message, strpos(p_message || E'\n', E'\n') + 1), ''), '/admin/system'
    from public.user_roles roles
    join public.profiles p on p.id = roles.user_id and p.banned_at is null
    where roles.role_code in ('super_admin', 'admin');
  end if;
  return true;
end;
$$;

revoke all on function public.save_monitor_result(jsonb, jsonb, text) from public, anon, authenticated;
grant execute on function public.save_monitor_result(jsonb, jsonb, text) to service_role;

-- ซ่อนการแจ้งเตือนนี้จากเจ้าของแถวด้วย หากถูกถอดสิทธิ์ผู้ดูแลในภายหลัง
create policy "system notices for administrators" on public.notifications as restrictive
for all to authenticated using (
  type <> 'system_monitor' or exists (
    select 1 from public.user_roles r
    where r.user_id = (select auth.uid()) and r.role_code in ('super_admin', 'admin')
  )
);
