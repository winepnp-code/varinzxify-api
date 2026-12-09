import { PUBLIC_CACHE, routes } from '../../common/router/router';

import { channelService } from './channel.service';

/**
 * API ช่องทางขาย (สาธารณะ ไม่ต้องเข้าระบบ) — รายละเอียดดู README.md ในโฟลเดอร์นี้
 *   GET /api/v1/channels                  ช่องทางที่เปิด + โหมดหน้าแรก
 *   GET /api/v1/channels/:key/products    สินค้าของช่องทาง (games / fonts) รับ query แบบเดียวกับ /products
 */
const r = routes('/channels');

r.get('', () => channelService.list(), { cache: PUBLIC_CACHE(60) });
r.get(
  '/:key/products',
  (c) => channelService.products(c.param('key'), c.query),
  { paged: true, cache: PUBLIC_CACHE(60) },
);

export const channelController = r.list;
