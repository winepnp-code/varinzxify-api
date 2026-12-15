-- ฐานจริงที่ลงเฉพาะ migrations ต้องมีชุดสิทธิ์สำหรับ actor.guard.ts โดยไม่ต้องใส่ข้อมูลร้านตัวอย่าง
-- ผูกสิทธิ์ตั้งต้นเฉพาะบทบาทที่เพิ่งสร้าง ไม่แก้สิทธิ์ที่ร้านกำหนดเอง และไม่แตะ user_roles
with defaults (code, description) as (values
  ('products.manage', 'สินค้า หมวดหมู่ แพ็กเกจ'),
  ('inventory.manage', 'สต๊อกและนำเข้าข้อมูล'),
  ('orders.manage', 'คำสั่งซื้อและการส่งมอบ'),
  ('payments.manage', 'ชำระเงิน ตรวจสลิป คืนเงิน'),
  ('customers.read', 'ดูข้อมูลสมาชิก'),
  ('customers.manage', 'จัดการสมาชิก: แก้ข้อมูล รหัสผ่าน ระงับบัญชี ยอดเงิน'),
  ('memberships.manage', 'สมาชิก VIP'),
  ('rewards.manage', 'กติกาดาวและของรางวัล'),
  ('reviews.moderate', 'ตรวจรีวิว'),
  ('coupons.manage', 'คูปอง'),
  ('promotions.manage', 'โปรโมชั่นและแนะนำเพื่อน'),
  ('support.manage', 'แจ้งปัญหาและเคลม'),
  ('content.manage', 'แบนเนอร์ ประกาศ เนื้อหา Section หน้าแรก'),
  ('notifications.manage', 'ส่งการแจ้งเตือน'),
  ('reports.read', 'รายงานยอดขาย'),
  ('reports.financial', 'รายงานต้นทุนและกำไร'),
  ('staff.manage', 'พนักงานและสิทธิ์'),
  ('audit.read', 'ประวัติการดำเนินการ'),
  ('settings.manage', 'ตั้งค่าหน้าร้านและระบบ')
), added_permissions as (
  insert into public.permissions (code, description)
  select code, description from defaults
  on conflict (code) do nothing
), added_roles as (
  insert into public.roles (code, name, rank) values
    ('super_admin', 'Super Admin', 1),
    ('admin', 'Admin', 2),
    ('staff', 'Staff', 3)
  on conflict (code) do nothing
  returning code
)
insert into public.role_permissions (role_code, permission_code)
select r.code, p.code from added_roles r cross join defaults p
where r.code = 'super_admin'
   or (r.code = 'admin' and p.code not in ('staff.manage', 'audit.read'))
   or (r.code = 'staff' and p.code in (
     'orders.manage', 'inventory.manage', 'support.manage',
     'reviews.moderate', 'customers.read', 'reports.read'
   ))
on conflict do nothing;
