alter table public.roles drop constraint if exists roles_code_check;
alter table public.roles add constraint roles_code_check
  check (code in ('super_admin', 'admin', 'secretary', 'staff', 'customer', 'reseller'));

insert into public.roles (code, name, rank) values
  ('super_admin', 'Super Admin', 1),
  ('admin', 'Admin', 2)
on conflict (code) do nothing;

insert into public.roles (code, name, rank)
values ('secretary', 'เลขา', 6)
on conflict (code) do nothing;

insert into public.permissions (code, description) values
  ('wallet.manage', 'จัดการเติมเงินและยอดกระเป๋า'),
  ('orders.manage', 'คำสั่งซื้อและการส่งมอบ'),
  ('customers.read', 'ดูข้อมูลสมาชิก'),
  ('support.manage', 'แจ้งปัญหาและเคลม'),
  ('products.manage', 'สินค้า หมวดหมู่ แพ็กเกจ'),
  ('inventory.manage', 'สต๊อกและนำเข้าข้อมูล'),
  ('reports.read', 'รายงานยอดขาย')
on conflict (code) do nothing;

insert into public.role_permissions (role_code, permission_code)
values ('admin', 'wallet.manage')
on conflict do nothing;

insert into public.role_permissions (role_code, permission_code)
select 'super_admin', code from public.permissions
on conflict do nothing;

insert into public.role_permissions (role_code, permission_code) values
  ('secretary', 'orders.manage'),
  ('secretary', 'customers.read'),
  ('secretary', 'support.manage'),
  ('secretary', 'products.manage'),
  ('secretary', 'inventory.manage'),
  ('secretary', 'wallet.manage'),
  ('secretary', 'reports.read')
on conflict do nothing;
