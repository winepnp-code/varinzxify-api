create or replace function public.has_permission(p_code text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.user_roles ur
    join public.role_permissions rp on rp.role_code = ur.role_code
    where ur.user_id = (select auth.uid())
      and rp.permission_code = p_code
      and (ur.role_code = 'super_admin' or (ur.role_code = 'admin' and p_code <> 'staff.manage'))
  );
$$;

create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.user_roles
    where user_id = (select auth.uid()) and role_code in ('super_admin', 'admin')
  );
$$;
