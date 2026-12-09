import { routes } from '../../common/router/router';

import { mailCodeService } from './mail-code.service';

/**
 * รับรหัสยืนยันจากอีเมล — รายละเอียดใน README.md
 *   GET  /api/v1/mail-codes                      บริการที่เปิด + ต้องเข้าสู่ระบบไหม (สาธารณะ)
 *   POST /api/v1/mail-codes/lookup               { service, email } → รหัส/ลิงก์ล่าสุด (จำกัด 6 ครั้ง/นาที)
 * หลังบ้าน:
 *   GET  /api/v1/admin/mail-codes/inbox          กล่องอีเมลที่ตั้งไว้ (ไม่คืนรหัสผ่าน) (settings.manage)
 *   PUT  /api/v1/admin/mail-codes/inbox          บันทึกแล้วล็อกทันที (super_admin)
 *   POST /api/v1/admin/mail-codes/inbox/unlock   ปลดล็อก ต้องพิมพ์ "ปลดล็อก" (super_admin)
 *   POST /api/v1/admin/mail-codes/inbox/test     ทดสอบล็อกอิน IMAP
 *   GET  /api/v1/admin/mail-codes/lookups        ประวัติการค้น 100 รายการล่าสุด (orders.manage)
 */
const r = routes('');

r.get('/mail-codes', () => mailCodeService.config());
r.post(
  '/mail-codes/lookup',
  async (c) => mailCodeService.lookup(await c.actor(), await c.body(), c.ip),
  { rate: 'mailcode' },
);

r.get('/admin/mail-codes/inbox', async (c) =>
  mailCodeService.inboxStatus(await c.actor()),
);
r.put(
  '/admin/mail-codes/inbox',
  async (c) => mailCodeService.saveInbox(await c.actor(), await c.body()),
  {
    rate: 'write',
  },
);
r.post(
  '/admin/mail-codes/inbox/unlock',
  async (c) => mailCodeService.unlockInbox(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/mail-codes/inbox/test',
  async (c) => mailCodeService.testInbox(await c.actor()),
  {
    rate: 'write',
  },
);
r.get('/admin/mail-codes/lookups', async (c) =>
  mailCodeService.lookups(await c.actor()),
);

export const mailCodeController = r.list;
