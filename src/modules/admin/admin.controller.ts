import { requirePermission } from '../../common/guards/actor.guard';
import { errors } from '../../common/http/http';
import { routes } from '../../common/router/router';
import { inventoryService } from '../inventory';
import { nethinatConnection } from '../line-stickers/nethinat.connection';
import { orderService } from '../orders';
import { gameDeliveryQueue, runGameDelivery } from '../orders/game-delivery';
import { paymentService } from '../payments';
import { productService } from '../products';
import { reviewService } from '../reviews';
import { settingsService } from '../settings';
import { supportService } from '../support';
import { memberService, userService } from '../users';
import { walletService } from '../wallet';
import { mediaService } from './media';

import { adminService } from './admin.service';
import { crudService } from './crud.service';
import { emailAdminService } from './email-admin.service';
import { retentionService } from './retention.service';
import { storageService } from './storage.service';
import { systemStatus } from './system-monitor';
import { opsService } from './operations.service';
import { getResource } from './resources';
import { worklistService } from './worklist.service';

/**
 * Back office. Every handler passes the actor to a service that checks the permission itself:
 * hiding menus in the web UI is never what protects these.
 */
const r = routes('/admin');
r.get('/line-stickers/connection', async (c) => nethinatConnection.status(await c.actor()));
r.get('/line-stickers/connection/balance', async (c) => nethinatConnection.balance(await c.actor()), { rate: 'api' });
r.put('/line-stickers/connection', async (c) => nethinatConnection.save(await c.actor(), await c.body()), { rate: 'write' });
r.post('/line-stickers/connection/test', async (c) => nethinatConnection.test(await c.actor()), { rate: 'write' });
r.get('/game-delivery', async (c) =>
  gameDeliveryQueue(await c.actor(), c.query.recent === '1'),
);
r.post(
  '/game-delivery/run',
  async (c) => {
    requirePermission(await c.actor(), 'orders.manage');
    return runGameDelivery();
  },
  { rate: 'write' },
);

type Body = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const CLAIM_STATUSES = [
  'reviewing',
  'approved',
  'replaced',
  'refunded',
  'rejected',
] as const;
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T => {
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v))
    return v as T;
  throw errors.badRequest();
};

/* ---------- dashboard / reports / audit ---------- */
/** งานค้างทั้งหมด (Dashboard) และจำนวนต่อคิว (ป้ายตัวเลขเมนู) — คำนวณสดทุกครั้ง */
r.get('/worklist', async (c) => worklistService.list(await c.actor()));
r.get('/worklist/counts', async (c) => worklistService.counts(await c.actor()));
r.get('/dashboard', async (c) =>
  adminService.dashboard(await c.actor(), c.query.day || undefined),
);
r.get('/dashboard/summary', async (c) =>
  adminService.dashboardSummary(await c.actor()),
);
r.get('/dashboard/balances', async (c) =>
  adminService.balanceHolders(await c.actor(), c.query),
  { paged: true },
);
r.get('/sales-series', async (c) =>
  adminService.salesSeries(
    await c.actor(),
    Math.min(Math.max(Number(c.query.days) || 14, 1), 90),
  ),
);
// สัดส่วนยอดขาย (กราฟวงกลม Dashboard) → adminService.salesMix
r.get('/sales-mix', async (c) =>
  adminService.salesMix(
    await c.actor(),
    Math.min(Math.max(Number(c.query.days) || 30, 1), 90),
  ),
);
r.get('/reports', async (c) =>
  opsService.salesReport(await c.actor(), c.query),
);
// แถบสรุปยอดขาย วันนี้/สัปดาห์/เดือน/สะสม (หน้า /admin/reports) → opsService.salesPeriods
r.get('/reports/periods', async (c) =>
  opsService.salesPeriods(await c.actor()),
);
r.get(
  '/audit-logs',
  async (c) => adminService.auditLogs(await c.actor(), c.query),
  { paged: true },
);

/* ---------- CSV export (UTF-8 BOM so Thai opens correctly in Excel) ---------- */
r.get('/export/:resource', async (c) => {
  const actor = await c.actor();
  const key = c.param('resource');
  const csv =
    key === 'orders'
      ? await opsService.exportOrders(actor, c.query)
      : await crudService.exportCsv(actor, key, c.query);
  return new Response(csv, {
    headers: {
      'Cache-Control': 'no-store, private',
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${key}-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
});

/* ---------- customers ---------- */
r.get('/media',async c=>mediaService.list(await c.actor(),c.query));
r.post('/media',async c=>mediaService.save(await c.actor(),await c.body()));
r.patch('/media',async c=>mediaService.organize(await c.actor(),await c.body()));
r.get('/customers', async (c) => userService.search(await c.actor(), c.query), {
  paged: true,
});
r.get('/customers/:id', async (c) =>
  opsService.customerDetail(await c.actor(), c.param('id')),
);
r.post('/customers/:id/stars', async (c) => {
  const b = await c.body<Body>();
  return opsService.adjustStars(
    await c.actor(),
    c.param('id'),
    Number(b.delta),
    str(b.note),
  );
});

r.patch('/customers/:id', async (c) =>
  memberService.update(await c.actor(), c.param('id'), await c.body()),
);
r.post('/customers/:id/password', async (c) =>
  memberService.setPassword(await c.actor(), c.param('id'), await c.body()),
);
// ลบรูปโปรไฟล์ / ดูประวัติการแก้ไขบัญชี (users/member.service.ts · ตาราง profile_history)
r.delete('/customers/:id/avatar', async (c) =>
  memberService.removeAvatar(await c.actor(), c.param('id')),
);
r.get('/customers/:id/history', async (c) =>
  memberService.history(await c.actor(), c.param('id')),
);
r.post('/customers/:id/ban', async (c) =>
  memberService.ban(await c.actor(), c.param('id'), await c.body()),
);
r.post('/customers/:id/unban', async (c) =>
  memberService.unban(await c.actor(), c.param('id')),
);
// ตั้งตำแหน่ง / ลบสมาชิก / ยอดเติมเงินรวม (แผงจัดการสมาชิกหน้า /admin/customers)
r.put('/customers/:id/role', async (c) =>
  memberService.setRole(await c.actor(), c.param('id'), await c.body()),
);
r.delete('/customers/:id', async (c) =>
  memberService.remove(await c.actor(), c.param('id')),
);
r.get('/customers/:id/topups', async (c) =>
  walletService.topupSummary(await c.actor(), c.param('id')),
);
// ตั้ง/ยกเลิกตัวแทน → ราคาตัวแทน + โควตาแอปพรีเมียม (users/member.service.ts setReseller)
r.post('/customers/:id/reseller', async (c) =>
  memberService.setReseller(await c.actor(), c.param('id'), await c.body()),
);
r.post('/customers/:id/balance', async (c) =>
  walletService.adjust(await c.actor(), c.param('id'), await c.body()),
);
r.get(
  '/customers/:id/wallet',
  async (c) => walletService.history(await c.actor(), c.param('id'), c.query),
  { paged: true },
);

/* ---------- wallet top-ups ---------- */
r.get('/wallet/topups', async (c) =>
  walletService.topupQueue(
    await c.actor(),
    oneOf(c.query.status ?? 'pending', [
      'pending',
      'approved',
      'rejected',
    ] as const),
    c.query.q,
  ),
);
r.get('/wallet/topups/reconcile', async (c) => walletService.qrQueue(await c.actor(), c.query.q));
r.post('/wallet/topups/reconcile/:id', async (c) => walletService.reviewQr(await c.actor(), c.param('id'), await c.body()));
r.post('/wallet/topups/review', async (c) =>
  walletService.reviewTopup(await c.actor(), await c.body()),
);

/* ---------- orders ---------- */
r.get(
  '/orders',
  async (c) => orderService.listAdmin(await c.actor(), c.query),
  { paged: true },
);
r.get('/orders/:id', async (c) =>
  opsService.orderDetail(await c.actor(), c.param('id')),
);
r.post('/orders/:id/cancel', async (c) =>
  opsService.cancelOrder(await c.actor(), c.param('id')),
);
r.post('/orders/:id/resend-receipt', async (c) => {
  await opsService.resendReceipt(await c.actor(), c.param('id'));
  return null;
});
r.post('/order-items/:id/font-email-sent', async (c) => inventoryService.confirmFontEmailSent(await c.actor(), c.param('id')));
r.post('/order-items/:id/deliver', async (c) =>
  inventoryService.deliverManually(
    await c.actor(),
    c.param('id'),
    str((await c.body<Body>()).secret),
  ),
);
r.get(
  '/subscriptions',
  async (c) => opsService.subscriptionsList(await c.actor(), c.query),
  { paged: true },
);

/* ---------- payments ---------- */
r.get('/payments/slips', async (c) =>
  opsService.slipQueue(
    await c.actor(),
    oneOf(c.query.status ?? 'pending', [
      'pending',
      'approved',
      'rejected',
    ] as const),
  ),
);
r.post('/payments/slips/review', async (c) =>
  paymentService.reviewSlip(await c.actor(), await c.body()),
);
/** Short-lived signed URL for a slip image */
r.post('/payments/slips/url', async (c) =>
  paymentService.slipUrl(await c.actor(), str((await c.body<Body>()).path)),
);
r.post(
  '/payments/refunds',
  async (c) => paymentService.refund(await c.actor(), await c.body()),
  { status: 201 },
);

/* ---------- products ---------- */
r.get(
  '/products',
  async (c) => opsService.productsList(await c.actor(), c.query),
  { paged: true },
);
r.post(
  '/products',
  async (c) => productService.upsert(await c.actor(), await c.body()),
  { status: 201 },
);
// จัดลำดับสินค้า (ต้องอยู่ก่อน /products/:id)
r.get('/products/order', async (c) =>
  productService.orderList(await c.actor(), str(c.query.category) || undefined),
);
r.post('/products/reorder', async (c) =>
  productService.reorder(await c.actor(), await c.body()),
);
r.post('/products/order/reset', async (c) =>
  productService.resetOrder(await c.actor(), await c.body()),
);
r.get('/products/:id', async (c) =>
  opsService.productDetail(await c.actor(), c.param('id')),
);
r.patch('/products/:id', async (c) =>
  productService.upsert(await c.actor(), await c.body(), c.param('id')),
);
r.delete(
  '/products/:id',
  async (c) => productService.archive(await c.actor(), c.param('id')),
  { status: 204 },
);
r.patch('/products/:id/status', async (c) =>
  opsService.setProductStatus(
    await c.actor(),
    c.param('id'),
    (await c.body<Body>()).status,
  ),
);
r.delete('/variants/:id', async (c) =>
  productService.removeVariant(await c.actor(), c.param('id')),
);
r.post('/variants/:id/restore', async (c) =>
  productService.restoreVariant(await c.actor(), c.param('id')),
);
r.patch('/variants/:id', async (c) =>
  opsService.setVariantActive(
    await c.actor(),
    c.param('id'),
    (await c.body<Body>()).active,
  ),
);
r.post(
  '/uploads',
  async (c) => {
    const b = await c.body<Body>();
    return opsService.assetUpload(await c.actor(), b.kind, str(b.content_type));
  },
  { status: 201 },
);
r.post(
  '/products/:id/images/upload',
  async (c) =>
    opsService.productImageUpload(
      await c.actor(),
      c.param('id'),
      str((await c.body<Body>()).content_type),
    ),
  { status: 201 },
);
r.post(
  '/products/:id/images',
  async (c) => {
    const b = await c.body<Body>();
    return opsService.productImageAttach(
      await c.actor(),
      c.param('id'),
      str(b.path),
      typeof b.alt === 'string' ? b.alt : undefined,
    );
  },
  { status: 201 },
);
r.delete(
  '/product-images/:id',
  async (c) => opsService.productImageRemove(await c.actor(), c.param('id')),
  { status: 204 },
);

/* ---------- inventory ---------- */
r.get('/inventory', async (c) => opsService.inventoryOverview(await c.actor()));
r.get('/inventory/low-stock', async (c) =>
  inventoryService.lowStock(await c.actor()),
);
/** JSON { variant_id, batch_label?, rows: [{ secret }] }, or text/csv with ?variant_id=&batch= */
r.post(
  '/inventory',
  async (c) => {
    const actor = await c.actor();
    if ((c.request.headers.get('content-type') ?? '').startsWith('text/csv')) {
      const variantId = c.query.variant_id;
      if (!variantId) throw errors.badRequest('ต้องระบุ variant_id');
      const text = await c.text();
      if (text.length > 2_000_000) throw errors.badRequest('ไฟล์ใหญ่เกิน 2MB');
      return inventoryService.importCsv(
        actor,
        variantId,
        text,
        c.query.batch || undefined,
      );
    }
    return inventoryService.import(actor, await c.body());
  },
  { status: 201 },
);
r.put('/variants/:id/stock-counter', async (c) => {
  const v = (await c.body<Body>()).value;
  return opsService.setStockCounter(
    await c.actor(),
    c.param('id'),
    v === null ? null : Number(v),
  );
});
r.post('/variants/:id/void-stock', async (c) =>
  opsService.voidAvailableStock(
    await c.actor(),
    c.param('id'),
    Number((await c.body<Body>()).count),
  ),
);

/* ---------- reviews / rewards / referrals ---------- */
r.get('/reviews', async (c) =>
  opsService.reviewsQueue(await c.actor(), c.query.status || undefined),
);
r.patch('/reviews/:id', async (c) =>
  reviewService.moderate(
    await c.actor(),
    c.param('id'),
    oneOf((await c.body<Body>()).decision, ['published', 'rejected'] as const),
  ),
);
r.patch('/reviews/:id/visibility', async (c) =>
  reviewService.setVisibility(
    await c.actor(),
    c.param('id'),
    oneOf((await c.body<Body>()).status, ['published', 'rejected'] as const),
  ),
);
r.post('/reviews/:id/reply', async (c) =>
  reviewService.reply(await c.actor(), c.param('id'), await c.body()),
);
r.patch('/reviews/:id/pin', async (c) => {
  const { pinned } = await c.body<{ pinned?: unknown }>();
  if (typeof pinned !== 'boolean') throw errors.badRequest();
  return reviewService.pin(await c.actor(), c.param('id'), pinned);
});
r.get('/redemptions', async (c) =>
  opsService.redemptionsList(await c.actor(), c.query.status || undefined),
);
r.patch('/redemptions/:id', async (c) =>
  opsService.setRedemptionStatus(
    await c.actor(),
    c.param('id'),
    oneOf((await c.body<Body>()).status, ['fulfilled', 'cancelled'] as const),
  ),
);
r.get('/referrals', async (c) => opsService.referralsList(await c.actor()));

/* ---------- support ---------- */
r.get(
  '/support',
  async (c) => opsService.ticketsList(await c.actor(), c.query),
  { paged: true },
);
r.get('/support/:id', async (c) =>
  opsService.ticketDetail(await c.actor(), c.param('id')),
);
r.patch('/support/:id', async (c) =>
  opsService.setTicketStatus(
    await c.actor(),
    c.param('id'),
    str((await c.body<Body>()).status),
  ),
);
r.post(
  '/support/:id/replies',
  async (c) =>
    supportService.reply(
      await c.actor(),
      c.param('id'),
      str((await c.body<Body>()).body),
    ),
  { status: 201 },
);
r.patch('/claims/:id', async (c) => {
  const b = await c.body<Body>();
  return supportService.updateClaim(
    await c.actor(),
    c.param('id'),
    oneOf(b.status, CLAIM_STATUSES),
    str(b.note),
  );
});

/* ---------- notifications ---------- */
r.post(
  '/broadcasts',
  async (c) => opsService.broadcast(await c.actor(), await c.body()),
  { status: 201 },
);

/* ---------- staff & permissions ---------- */
r.get('/staff', async (c) => opsService.staffList(await c.actor()));
r.post('/staff', async (c) => {
  const b = await c.body<Body>();
  return opsService.grantRoleByCode(
    await c.actor(),
    str(b.customer_code),
    oneOf(b.role, ['admin', 'secretary', 'staff'] as const),
    b.grant !== false,
  );
});
r.get('/permissions', async (c) =>
  opsService.permissionMatrix(await c.actor()),
);
r.put('/permissions', async (c) => {
  const b = await c.body<Body>();
  return opsService.setRolePermission(
    await c.actor(),
    str(b.role),
    str(b.permission),
    b.grant === true,
  );
});

/* ---------- store settings & home sections ---------- */
r.get('/settings/:key', async (c) =>
  settingsService.getOne(await c.actor(), c.param('key')),
);
r.put('/settings/:key', async (c) =>
  settingsService.updateSetting(
    await c.actor(),
    c.param('key'),
    await c.body(),
  ),
);
r.put('/sections', async (c) =>
  settingsService.updateSections(await c.actor(), await c.body()),
);

/* ---------- generic CRUD resources (coupons, banners, FAQs, ...) ---------- */
function resource(key: string) {
  const config = getResource(key);
  if (!config) throw errors.notFound('ประเภทข้อมูล');
  return config;
}
/** Form/table metadata the back office renders from */
r.get('/r/:resource/meta', async (c) => {
  const { key, label, permission, fields, softDeleteColumn } = resource(
    c.param('resource'),
  );
  requirePermission(await c.actor(), permission);
  return {
    key,
    label,
    permission,
    fields,
    softDelete: Boolean(softDeleteColumn),
  };
});
r.get(
  '/r/:resource',
  async (c) => crudService.list(await c.actor(), c.param('resource'), c.query),
  { paged: true },
);
r.post(
  '/r/:resource',
  async (c) =>
    crudService.save(await c.actor(), c.param('resource'), await c.body()),
  { status: 201 },
);
r.get('/r/:resource/:id', async (c) =>
  crudService.get(await c.actor(), c.param('resource'), c.param('id')),
);
r.patch('/r/:resource/:id', async (c) =>
  crudService.save(
    await c.actor(),
    c.param('resource'),
    await c.body(),
    c.param('id'),
  ),
);
r.patch('/r/:resource/:id/toggle', async (c) =>
  crudService.toggle(
    await c.actor(),
    c.param('resource'),
    c.param('id'),
    await c.body(),
  ),
);
r.delete(
  '/r/:resource/:id',
  async (c) =>
    crudService.remove(await c.actor(), c.param('resource'), c.param('id')),
  { status: 204 },
);

// อีเมลถึงลูกค้า: สถานะช่องทาง + ส่งอีเมลทดสอบ (email-admin.service.ts → shared/mail/email.service.ts)
r.get('/email', async (c) => emailAdminService.status(await c.actor()));
r.post(
  '/email/test',
  async (c) => emailAdminService.test(await c.actor(), await c.body()),
  { rate: 'write' },
);
// พื้นที่เก็บข้อมูล: ใช้ไป/เหลือ/เพดาน (storage.service.ts ← DB storage_usage() · เพดาน env SITE_STORAGE_LIMIT_MB)
r.get('/storage', async (c) => storageService.usage(await c.actor()));
// สถานะระบบ (หน้า /admin/system) ← system-monitor.ts
r.get('/system/status', async (c) => systemStatus(await c.actor()));
// ลบสลิป/ประวัติเก่า: ดูยอดที่จะลบ + ลบตอนนี้ (retention.service.ts ← DB retention_slips / retention_logs)
r.get('/retention', async (c) => retentionService.status(await c.actor()));
r.post('/retention/run', async (c) => retentionService.run(await c.actor()), {
  rate: 'write',
});

export const adminController = r.list;
