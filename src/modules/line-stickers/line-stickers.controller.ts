import { AppError, errors } from '../../common/http/http';
import { routes } from '../../common/router/router';
import { channelService } from '../channels/channel.service';
import { getLineStickerImages, linePreviewKind } from './line-store.catalog';
import { lineStickers } from './line-stickers.service';

const r = routes();
r.get('/line-stickers', async (c) => lineStickers.catalog(await c.actor(), c.query.q, c.query.source, c.query.page, c.query.tab));
r.get('/line-stickers/melodies', async (c) => lineStickers.melodies(await c.actor(), c.query.q, c.query.page), { rate: 'api' });
r.get('/line-stickers/quote/:code', async (c) => lineStickers.quote(await c.actor(), c.param('code')), { rate: 'api' });
r.get('/line-stickers/recommendations/:code', async (c) => lineStickers.recommendations(await c.actor(), c.param('code')), { rate: 'api' });
r.get('/line-stickers/products/:code/preview', async (c) => {
  await channelService.assertOn('line-stickers');
  const code = c.param('code');
  if (!/^[1-9]\d{0,11}$/.test(code)) throw errors.badRequest('รหัสสติกเกอร์ไม่ถูกต้อง');
  return getLineStickerImages(code).catch(() => {
    throw new AppError(502, 'line_sticker_preview_unavailable', 'โหลดตัวอย่างสติกเกอร์ไม่สำเร็จ');
  });
}, { rate: 'api' });
r.get('/line-stickers/previews/:kind', async (c) => lineStickers.previews(await c.actor(), linePreviewKind.parse(c.param('kind')), c.query.page, c.query.q, c.query.item));
r.post('/line-stickers/recipient-check', async (c) => lineStickers.checkRecipient(await c.actor(), await c.body()), { rate: 'lineRecipient' });
r.post('/line-stickers/orders', async (c) => lineStickers.buy(await c.actor(), await c.body()), { status: 201, rate: 'checkout' });
r.get('/line-stickers/orders/:id', async (c) => lineStickers.status(await c.actor(), c.param('id')));
r.get('/admin/line-stickers', async (c) => lineStickers.admin(await c.actor()));
r.get('/admin/line-stickers/price-checks', async (c) => lineStickers.priceChecks(await c.actor(), c.query), { rate: 'api' });
r.post('/admin/line-stickers/price-checks/:code/recheck', async (c) => lineStickers.recheckPrice(await c.actor(), c.param('code')), { rate: 'write' });
r.get('/admin/line-stickers/lookup', async (c) => lineStickers.lookup(await c.actor(), c.query.q), { rate: 'api' });
r.put('/admin/line-stickers/products', async (c) => lineStickers.saveProduct(await c.actor(), await c.body()), { rate: 'write' });
r.put('/admin/line-stickers/markup', async (c) => lineStickers.saveMarkup(await c.actor(), await c.body()), { rate: 'write' });
r.put('/admin/line-stickers/planned-price', async (c) => lineStickers.savePlannedPrice(await c.actor(), await c.body()), { rate: 'write' });
r.post('/admin/line-stickers/orders/:id/recheck', async (c) => lineStickers.recheck(await c.actor(), c.param('id')), { rate: 'write' });
export const lineStickersController = r.list;
