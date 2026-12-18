import { routes } from '../../common/router/router';

import { requirePermission } from '../../common/guards/actor.guard';
import {
  saveTelegramToken,
  sendTelegram,
  telegramTokenStatus,
} from '../../shared/notify/telegram';

import { premiumOps } from './premium.ops';
import { providerService } from './premium.provider';
import { premiumKinds, premiumService } from './premium.service';

/**
 * API ระบบแอปพรีเมียม (รายละเอียดใน README.md)
 * หน้าร้าน:
 *   GET  /api/v1/premium/products/:id            ข้อมูลก่อนซื้อของแพ็กเกจพรีเมียมในสินค้า (สาธารณะ ไม่มีค่าความลับ)
 *   POST /api/v1/premium/buy                     ซื้อทันทีด้วยยอดเงิน { variant_id, quantity, inputs, idempotency_key }
 *   GET  /api/v1/premium/orders/:id/delivery     ข้อมูลรับสินค้าทั้งออเดอร์ (เจ้าของ/แอดมิน orders.manage · คนอื่น 404)
 *   POST /api/v1/premium/units/:id/claim         แจ้งเคลมหน่วย { reason } → เปิดเรื่องให้แอดมินเปลี่ยน (เจ้าของเท่านั้น)
 *   GET  /api/v1/premium/reseller-prices?ids=  ราคาตัวแทนต่ำสุดต่อสินค้า (การ์ดสินค้า · เฉพาะตัวแทน)
 *   GET  /api/v1/premium/products/:id/me         ราคาของผู้ซื้อคนนี้ (ตัวแทน/VIP) + โควตาที่เหลือ          (ระยะ 3)
 *   POST /api/v1/premium/buy-direct              จ่ายตรง QR/บัตร { ...buy, method, card_token? }           (ระยะ 3)
 *   POST /api/v1/premium/units/:id/renew         ต่ออายุจอเดิมด้วยยอดเงิน { idempotency_key }              (ระยะ 3)
 * หลังบ้าน:
 *   GET  /api/v1/admin/premium/kinds                      ชนิดช่องที่ใช้ได้
 *   GET|POST /api/v1/admin/premium/templates              แม่แบบฟอร์ม (products.manage)
 *   PUT|DELETE /api/v1/admin/premium/templates/:id
 *   GET  /api/v1/admin/premium/variants                   รายการแพ็กเกจ (ไว้เลือก) + สต๊อกพร้อมขาย
 *   GET|PUT /api/v1/admin/premium/variants/:id/setup      ผูกแพ็กเกจกับแม่แบบ + กฎ + วันหมดอายุ
 *   POST /api/v1/admin/premium/stock                      เพิ่มสต๊อกหลายฟอร์ม (dry_run = ดูสรุป) (inventory.manage)
 *   GET  /api/v1/admin/premium/receipts?variant=          รอบรับเข้า (+ โครงฟอร์มไว้คัดลอก ไม่มีค่าความลับ)
 *   GET  /api/v1/admin/premium/units?variant=&receipt=&status=&expires_before=   หน่วยรายจอ
 *   GET|PUT /api/v1/admin/premium/sets/:id                ดู/แก้ชุด
 *   POST /api/v1/admin/premium/sets/:id/pause             พักขาย/เปิดขายทั้งชุด + ออเดอร์ที่ได้รับผลกระทบ
 *   POST /api/v1/admin/premium/sets/:id/notify            แจ้งเตือนลูกค้าทุกคนที่ได้หน่วยจากชุดนี้ { title, message }
 *   POST /api/v1/admin/premium/products/:id/copy          คัดลอกสินค้าเป็นร่าง
 *   GET  /api/v1/admin/premium/worklist                   งานค้าง 4 หมวด (inventory.manage)
 *   GET  /api/v1/admin/premium/claims?status=              เคลมรายจอ (inventory.manage / support.manage)
 *   POST /api/v1/admin/premium/claims/:id/replace|reject   เปลี่ยนเฉพาะหน่วยนั้น / ไม่อนุมัติ
 *   POST /api/v1/admin/premium/units/bulk                  อัปเดตหลายจอ (pause|resume|reviewed|void)
 *   POST /api/v1/admin/premium/outbox/:id/retry            ส่งงานคิวเดิมใหม่
 * ระยะ 3:
 *   POST /api/v1/admin/premium/items/:id/fulfil            ส่งรายการที่จ่ายแล้วแต่รอของ/รอผู้ให้บริการ ตอนนี้ (orders.manage)
 *   POST /api/v1/admin/premium/items/:id/refund            คืนเป็นยอดเงิน { note? } (orders.manage)
 *   GET  /api/v1/admin/premium/report?from=&to=            รายงานต้นทุน/กำไรตามรอบรับเข้า (inventory.manage)
 *   GET|POST /api/v1/admin/premium/providers               ตัวเชื่อมผู้ให้บริการ (products.manage)
 *   PUT|DELETE /api/v1/admin/premium/providers/:id
 *   POST /api/v1/admin/telegram/test                       ส่งข้อความทดสอบเข้า Telegram ร้าน (settings.manage)
 * คลังกฎใช้ทรัพยากรหลังบ้านทั่วไป: /api/v1/admin/resources/rule_sets (admin/resources.ts)
 */
const r = routes('');

r.get('/premium/products/:id', (c) => premiumService.productInfo(c.param('id')));
r.post(
  '/premium/buy',
  async (c) => premiumService.buy(await c.actor(), await c.body(), c.ip),
  { status: 201 },
);
r.get('/premium/orders/:id/delivery', async (c) =>
  premiumService.delivery(await c.actor(), c.param('id')),
);

r.post(
  '/premium/units/:id/claim',
  async (c) => premiumService.claim(await c.actor(), c.param('id'), await c.body(), c.ip),
  { status: 201 },
);
r.post(
  '/admin/premium/sets/:id/notify',
  async (c) => premiumService.notifySet(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);

// API หลังบ้านทุกตัวต้องตรวจสิทธิ์ แม้ข้อมูลเป็นค่าคงที่ (ไม่ล็อกอิน = 401, ลูกค้า = 403)
r.get('/admin/premium/kinds', async (c) => {
  requirePermission(await c.actor(), 'products.manage');
  return premiumKinds();
});
r.get('/admin/premium/templates', async (c) => premiumService.templates(await c.actor()));
r.post(
  '/admin/premium/templates',
  async (c) => premiumService.saveTemplate(await c.actor(), await c.body()),
  { status: 201, rate: 'write' },
);
r.put(
  '/admin/premium/templates/:id',
  async (c) => premiumService.saveTemplate(await c.actor(), await c.body(), c.param('id')),
  { rate: 'write' },
);
r.delete(
  '/admin/premium/templates/:id',
  async (c) => premiumService.deleteTemplate(await c.actor(), c.param('id')),
  { rate: 'write' },
);
r.get('/admin/premium/variants', async (c) => premiumService.variants(await c.actor()));
r.get('/admin/premium/rules/:id/usage', async (c) => premiumService.ruleUsage(await c.actor(), c.param('id')));
r.get('/admin/premium/variants/:id/setup', async (c) =>
  premiumService.variantSetup(await c.actor(), c.param('id')),
);
r.put(
  '/admin/premium/variants/:id/setup',
  async (c) => premiumService.saveVariantSetup(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/premium/stock',
  async (c) => premiumService.saveStock(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.get('/admin/premium/receipts', async (c) =>
  premiumService.receipts(await c.actor(), c.query.variant ?? ''),
);
r.get('/admin/premium/units', async (c) =>
  premiumService.units(await c.actor(), {
    variant: c.query.variant,
    receipt: c.query.receipt,
    status: c.query.status,
    expires_before: c.query.expires_before,
  }),
);
r.get('/admin/premium/sets/:id', async (c) => premiumService.set(await c.actor(), c.param('id')));
r.put(
  '/admin/premium/sets/:id',
  async (c) => premiumService.updateSet(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/premium/sets/:id/pause',
  async (c) => premiumService.pauseSet(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/premium/products/:id/copy',
  async (c) => premiumService.copyProduct(await c.actor(), c.param('id')),
  { status: 201, rate: 'write' },
);

// ระยะ 2: งานค้าง · เคลมรายจอ (แอดมินเปลี่ยน) · อัปเดตหลายรายการ · ส่งแจ้งเตือนใหม่
r.get('/admin/premium/worklist', async (c) => premiumService.worklist(await c.actor()));
r.get('/admin/premium/claims', async (c) => premiumService.claims(await c.actor(), c.query.status ?? 'pending'));
r.post(
  '/admin/premium/claims/:id/replace',
  async (c) => premiumService.replaceClaim(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/premium/claims/:id/reject',
  async (c) => premiumService.rejectClaim(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/premium/units/bulk',
  async (c) => premiumService.bulkUnits(await c.actor(), await c.body()),
  { rate: 'write' },
);
r.post(
  '/admin/premium/outbox/:id/retry',
  async (c) => premiumService.retryOutbox(await c.actor(), c.param('id')),
  { rate: 'write' },
);

// ระยะ 3: ราคาตัวแทน · จ่ายตรง QR/บัตร · ต่ออายุ · รายการรอส่ง · รายงาน · ผู้ให้บริการ · Telegram
r.get('/premium/products/:id/me', async (c) => premiumService.myPrices(await c.actor(), c.param('id')));
r.get('/premium/reseller-prices', async (c) => premiumService.resellerFromPrices(await c.actor(), c.query.ids));
r.post(
  '/premium/buy-direct',
  async (c) => premiumService.buyDirect(await c.actor(), await c.body(), c.ip),
  { status: 201 },
);
r.post(
  '/premium/units/:id/renew',
  async (c) => premiumService.renew(await c.actor(), c.param('id'), await c.body(), c.ip),
  { status: 201 },
);
r.post(
  '/admin/premium/items/:id/fulfil',
  async (c) => premiumService.fulfilItem(await c.actor(), c.param('id')),
  { rate: 'write' },
);
r.post(
  '/admin/premium/items/:id/refund',
  async (c) => premiumService.refundItem(await c.actor(), c.param('id'), await c.body()),
  { rate: 'write' },
);
r.get('/admin/premium/report', async (c) =>
  premiumOps.report(await c.actor(), { from: c.query.from, to: c.query.to }),
);
r.get('/admin/premium/providers', async (c) => providerService.list(await c.actor()));
r.post(
  '/admin/premium/providers',
  async (c) => providerService.save(await c.actor(), await c.body()),
  { status: 201, rate: 'write' },
);
r.put(
  '/admin/premium/providers/:id',
  async (c) => providerService.save(await c.actor(), await c.body(), c.param('id')),
  { rate: 'write' },
);
r.delete(
  '/admin/premium/providers/:id',
  async (c) => providerService.remove(await c.actor(), c.param('id')),
  { rate: 'write' },
);
r.get('/admin/telegram/token', async (c) => {
  requirePermission(await c.actor(), 'settings.manage');
  return telegramTokenStatus();
});
r.put(
  '/admin/telegram/token',
  async (c) => {
    const actor = requirePermission(await c.actor(), 'settings.manage');
    return saveTelegramToken(await c.body(), actor.userId);
  },
  { rate: 'write' },
);
// ปุ่ม "ส่งข้อความทดสอบ" ที่ /admin/settings/telegram (shared/notify/telegram.ts)
r.post(
  '/admin/telegram/test',
  async (c) => {
    requirePermission(await c.actor(), 'settings.manage');
    await sendTelegram('✅ ทดสอบการแจ้งเตือนจากร้าน VARINZXIFY');
    return { ok: true };
  },
  { rate: 'write' },
);

export const premiumController = r.list;
