import { routes } from './common/router/router';
import { readiness } from './modules/admin/system-monitor';

/** System: health check */
const r = routes();

r.get('/health', async () => ({
  status: 'ok',
  time: new Date().toISOString(),
}));

// ตรวจความพร้อมจริง (ฐานข้อมูล + คิวงาน) → 503 เมื่อฐานข้อมูลล่ม ให้ตัวเช็ก uptime ภายนอกใช้ (admin/system-monitor.ts)
r.get('/health/ready', () => readiness());

export const appController = r.list;
