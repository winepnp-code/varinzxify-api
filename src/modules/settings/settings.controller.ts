import { PUBLIC_CACHE, routes } from '../../common/router/router';

import { settingsService } from './settings.service';

/** Public store settings and home sections (cached at the edge; admins' edits clear the Redis cache) */
const r = routes();

r.get(
  '/settings',
  async () => {
    const [settings, sections] = await Promise.all([
      settingsService.getPublic(),
      settingsService.getSections(),
    ]);
    return { settings, sections };
  },
  { cache: PUBLIC_CACHE(120) },
);
// 3 เส้นนี้หน้าเว็บ (varinzxify-client/src/lib/api/client.ts) เก็บแคชเองแล้ว และล้างทันทีเมื่อแอดมินบันทึก (revalidatePath)
// → ไม่ให้ Vercel CDN แคชซ้ำ (เดิม s-maxage=60 + stale-while-revalidate ทำให้ค่าตั้งร้าน/แบนเนอร์ขึ้นช้า 1–2 นาทีหลังบันทึก)
r.get('/storefront/settings', () => settingsService.getPublic());
r.get('/storefront/sections', () => settingsService.getSections());
r.get('/storefront/content', () => settingsService.getContent());

r.get(
  '/storefront/activity',
  async (c) => settingsService.activity(Number(c.query.limit) || 20),
  { cache: PUBLIC_CACHE(15) },
);
r.get('/storefront/stats', () => settingsService.stats(), {
  cache: PUBLIC_CACHE(60),
});

export const settingsController = r.list;
