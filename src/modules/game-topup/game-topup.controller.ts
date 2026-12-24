import { routes } from '../../common/router/router';

import { wepayConnection } from './game-topup.connection';
import { gameTopupService } from './game-topup.service';

/**
 * API ช่องทางเติมเกม (แยกจากร้านค้า ใช้เชื่อมกับเว็บ/แอปอื่นได้) — รายละเอียดใน README.md
 *   GET  /api/v1/game-topup/games?type=game|mobile|card   ค่ายที่เปิดขาย (สาธารณะ · ไม่ส่ง = เกม)
 *   GET  /api/v1/game-topup/games/:slug        แพ็กเกจ + เซิร์ฟเวอร์ + วิธีกรอก UID (สาธารณะ)
 *   POST /api/v1/game-topup/orders             สั่งเติม + จ่ายด้วยยอดเงิน (ต้องเข้าระบบ)
 *   GET  /api/v1/game-topup/orders/:id         สถานะเติมเกม (เจ้าของเท่านั้น)
 * หลังบ้าน:
 *   GET  /api/v1/admin/game-topup/provider     สถานะเชื่อม wePAY + ยอดเงิน (orders.manage)
 *   GET  /api/v1/admin/game-topup/connection          เชื่อม wePAY ที่ตั้งในหลังบ้าน (ไม่คืนรหัสผ่าน) — game-topup.connection.ts
 *   PUT  /api/v1/admin/game-topup/connection          บันทึก ชื่อผู้ใช้/รหัสผ่าน/IP แล้วล็อกทันที (super_admin)
 *   POST /api/v1/admin/game-topup/connection/unlock   ปลดล็อก ต้องพิมพ์ "ปลดล็อก" (super_admin)
 *   POST /api/v1/admin/game-topup/connection/test     ทดสอบเชื่อมต่อ (เช็กยอดเงิน)
 *   GET  /api/v1/admin/game-topup/catalog?type=gtopup|mtopup|cashcard   ค่ายทั้งหมดจาก wePAY + ส่วนลด/ตัวอย่างราคา (products.manage)
 *   POST /api/v1/admin/game-topup/import       นำเข้า/อัปเดตค่ายเป็นสินค้า { type, company_id, amounts? } (products.manage)
 *   GET  /api/v1/admin/game-topup/pricing      กฎกำไร + ส่วนลด wePAY ที่รู้ (topup-pricing.ts)
 *   PUT  /api/v1/admin/game-topup/pricing      ตั้งกฎกำไร ทั้งประเภท/รายค่าย แล้วคำนวณราคาใหม่ทันที
 *   PUT  /api/v1/admin/game-topup/rates        กรอกส่วนลด wePAY เอง (สำรอง)
 *   POST /api/v1/admin/game-topup/sync         ซิงก์ราคาจาก wePAY ตอนนี้ (wepay-sync.ts)
 *   GET  /api/v1/admin/game-topup/sync-log     ประวัติราคาเปลี่ยน
 *   POST /api/v1/admin/game-topup/jobs/:item   ลองใหม่ / ยืนยันสำเร็จ / คืนเงิน (orders.manage)
 *   GET  /api/v1/admin/game-topup/report?days=30   ยอดขาย/ทุน/กำไร/คืนเงิน รายวัน (reports.financial) — game-topup.report.ts
 * webhook ผลจาก wePAY: POST /api/webhooks/wepay (wepay.callback.ts)
 */
const r = routes('');

r.get('/game-topup/games', async (c) =>
  gameTopupService.games(c.query.type, await c.actor()),
);
r.get('/game-topup/games/:slug', async (c) =>
  gameTopupService.game(c.param('slug'), await c.actor()),
);
r.post(
  '/game-topup/orders',
  async (c) => gameTopupService.order(await c.actor(), await c.body(), c.ip),
  { status: 201, rate: 'checkout' },
);
r.get('/game-topup/orders/:id', async (c) =>
  gameTopupService.status(await c.actor(), c.param('id')),
);

r.get('/admin/game-topup/provider', async (c) =>
  gameTopupService.provider(await c.actor()),
);
r.get('/admin/game-topup/connection', async (c) =>
  wepayConnection.status(await c.actor()),
);
r.put(
  '/admin/game-topup/connection',
  async (c) => wepayConnection.save(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/game-topup/connection/unlock',
  async (c) => wepayConnection.unlock(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/game-topup/connection/test',
  async (c) => wepayConnection.test(await c.actor()),
  { rate: 'write' },
);
r.get('/admin/game-topup/catalog', async (c) =>
  gameTopupService.catalog(await c.actor(), c.query.type),
);
r.post(
  '/admin/game-topup/import',
  async (c) => gameTopupService.importGame(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post('/admin/game-topup/import-batch', async c =>
  gameTopupService.importBatch(await c.actor(),await c.body()), {rate:'write'});
r.get('/admin/game-topup/pricing', async (c) =>
  gameTopupService.pricing(await c.actor()),
);
r.put(
  '/admin/game-topup/pricing',
  async (c) => gameTopupService.savePricing(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.put(
  '/admin/game-topup/rates',
  async (c) => gameTopupService.saveRate(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/game-topup/sync',
  async (c) => gameTopupService.sync(await c.actor()),
  { rate: 'write' },
);
r.get('/admin/game-topup/sync-log', async (c) =>
  gameTopupService.syncLog(await c.actor()),
);
r.get('/admin/game-topup/report', async (c) =>
  gameTopupService.report(await c.actor(), c.query.days),
);
r.post(
  '/admin/game-topup/jobs/:item',
  async (c) =>
    gameTopupService.jobAction(
      await c.actor(),
      c.param('item'),
      await c.body(),
    ),
  { rate: 'write' },
);

export const gameTopupController = r.list;
