import { routes } from '../../common/router/router';

import { fontAdmin } from './font.admin';
import { centralPrices } from './font.prices';
import { fontService } from './font.service';

/**
 * ร้านขายฟอนต์ + ใบอนุญาต → README.md ในโฟลเดอร์นี้
 * ตะกร้า/สั่งซื้อ/ชำระเงินใช้ endpoint เดิม (/cart, /orders) · ที่นี่คือหน้าร้าน คลังฟอนต์ และหลังบ้านไฟล์ฟอนต์
 */
const r = routes();

/* ---------- สาธารณะ ---------- */
r.get('/fonts/home', async () => fontService.home(), { cache: 'public, s-maxage=60, stale-while-revalidate=300' });
// ตรวจใบอนุญาต: /fonts/verify?no=VZF-2027-000123 (ฟอร์ม) หรือ /fonts/verify/<token> (QR) · rate กันสุ่มเลขใบ
r.get('/fonts/verify', async (c) => fontService.verify({ no: c.query.no }), { rate: 'coupon' });
r.get('/fonts/verify/:token', async (c) => fontService.verify({ token: c.param('token') }), { rate: 'coupon' });
r.get('/fonts/items/:slug', async (c) => fontService.detail(c.param('slug')), {
  cache: 'public, s-maxage=60, stale-while-revalidate=300',
});

/* ---------- ลูกค้า (คลังฟอนต์ /account/fonts) ---------- */
r.get('/fonts/licenses', async (c) => fontService.mine(await c.actor()));
r.patch('/fonts/licenses/:id/holder', async (c) => fontService.setHolder(await c.actor(), c.param('id'), await c.body()), {
  rate: 'write',
});
r.get('/fonts/licenses/:id/upgrades', async (c) => fontService.upgradeOptions(await c.actor(), c.param('id')));
r.get('/fonts/licenses/:id/download', async (c) => fontService.download(await c.actor(), c.param('id')), { rate: 'write' });
r.get('/fonts/licenses/:id/certificate', async (c) => fontService.certificate(await c.actor(), c.param('id')), {
  rate: 'write',
});
// ปุ่มเดียวได้ทั้งไฟล์ฟอนต์ + ใบอนุญาต PDF (คืนลิงก์ 2 ไฟล์)
r.get('/fonts/licenses/:id/files', async (c) => fontService.files(await c.actor(), c.param('id')), { rate: 'write' });

/* ---------- หลังบ้าน ---------- */
// หน้าจัดการฟอนต์ /admin/fonts: สต๊อก + สร้าง/แก้ฟอนต์ (ข้อมูล + ราคาตามสิทธิ์)
r.get('/admin/fonts', async (c) => fontAdmin.list(await c.actor(), c.query));
// ราคากลางต่อประเภทใบอนุญาต: ตั้งทุกประเภทในหน้าเดียว (font.prices.ts) ← หน้าเว็บ /admin/fonts/prices
r.get('/admin/fonts/central/prices', async (c) => centralPrices.list(await c.actor()));
r.put('/admin/fonts/central/prices', async (c) => centralPrices.save(await c.actor(), await c.body()));
r.post('/admin/fonts', async (c) => fontAdmin.create(await c.actor(), await c.body()), { status: 201 });
r.put('/admin/fonts/:id', async (c) => fontAdmin.update(await c.actor(), c.param('id'), await c.body()));
r.get('/admin/fonts/products/:id', async (c) => fontAdmin.get(await c.actor(), c.param('id')));
r.put('/admin/fonts/products/:id', async (c) => fontAdmin.save(await c.actor(), c.param('id'), await c.body()));
r.post('/admin/fonts/products/:id/remove-preview', async (c) =>
  fontAdmin.removePreview(await c.actor(), c.param('id'), await c.body()),
);
r.post('/admin/fonts/products/:id/upload', async (c) => fontAdmin.uploadUrl(await c.actor(), c.param('id'), await c.body()));
r.post('/admin/fonts/products/:id/attach', async (c) => fontAdmin.attach(await c.actor(), c.param('id'), await c.body()));
r.get('/admin/fonts/licenses', async (c) => fontAdmin.licenses(await c.actor(), c.query), { paged: true });
r.post('/admin/fonts/licenses/:id/revoke', async (c) => fontAdmin.revoke(await c.actor(), c.param('id'), await c.body()), {
  rate: 'write',
});

export const fontController = r.list;
