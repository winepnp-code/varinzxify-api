import { routes } from '../../common/router/router';

import { receiptService } from './receipt.service';
import { taxService } from './tax.service';

/**
 * ใบกำกับภาษี (ขอจากการเติมเงินด้วยสลิป ยอด ≥ 1,000 บาท → เจ้าของร้านอนุมัติ)
 * รายละเอียด/ตัวอย่างการเรียก: README.md ในโฟลเดอร์นี้ · ตรรกะทั้งหมดอยู่ใน tax.service.ts
 * (POST /invoices แบบเดิม ออกใบเองทันทีต่อคำสั่งซื้อ ถูกปิดตามที่เจ้าของสั่ง)
 */
const r = routes();

/* ---------- ลูกค้า (ต้องเข้าระบบ) ---------- */
r.get('/receipts', async (c) => receiptService.mine(await c.actor()));
r.get('/receipts/:source/:id/pdf', async (c) =>
  receiptService.pdf(await c.actor(), c.param('source'), c.param('id')),
);
r.post(
  '/receipts/:source/:id/email',
  async (c) =>
    receiptService.email(await c.actor(), c.param('source'), c.param('id')),
  { rate: 'write' },
);
r.get('/tax/eligible', async (c) => taxService.eligible(await c.actor()));
r.get('/tax/requests', async (c) => taxService.mine(await c.actor()));
r.post(
  '/tax/requests',
  async (c) => taxService.create(await c.actor(), await c.body()),
  { status: 201, rate: 'write' },
);
r.patch(
  '/tax/requests/:id',
  async (c) =>
    taxService.update(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.post('/tax/requests/:id/cancel', async (c) =>
  taxService.cancel(await c.actor(), c.param('id')),
);
r.get('/tax/profiles', async (c) => taxService.profiles(await c.actor()));
r.post(
  '/tax/profiles',
  async (c) => taxService.saveProfile(await c.actor(), await c.body()),
  { status: 201, rate: 'write' },
);
r.delete('/tax/profiles/:id', async (c) =>
  taxService.deleteProfile(await c.actor(), c.param('id')),
);
r.get('/tax/invoices/:id', async (c) =>
  taxService.invoice(await c.actor(), c.param('id')),
);
// ลิงก์ดาวน์โหลด PDF ต้นฉบับ อายุ 5 นาที (tax-document.ts)
r.get('/tax/invoices/:id/pdf', async (c) =>
  taxService.pdf(await c.actor(), c.param('id')),
);
r.post(
  '/tax/invoices/:id/email',
  async (c) => taxService.sendEmail(await c.actor(), c.param('id')),
  { rate: 'write' },
);

/* ---------- หลังบ้าน (สิทธิ์ payments.manage) ---------- */
r.get('/admin/tax/requests', async (c) =>
  taxService.queue(await c.actor(), c.query.status ?? 'pending'),
);
r.post('/admin/tax/requests/:id/review', async (c) =>
  taxService.review(await c.actor(), c.param('id'), await c.body()),
);
r.post(
  '/admin/tax/requests/:id/void',
  async (c) =>
    taxService.void(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.post('/admin/tax/requests/:id/resend', async (c) =>
  taxService.resend(await c.actor(), c.param('id')),
);

export const invoiceController = r.list;
