import { logger } from '../../common/logger/logger';
import { db } from '../../database/supabase.service';

/**
 * แจ้ง Telegram "[อัปเดตเว็บ]" เมื่อทีมงานแก้หน้าเว็บผ่าน API หลังบ้าน
 *   เรียกจาก: common/router/router.ts หลัง route /admin/* ที่ไม่ใช่ GET ทำงานสำเร็จ
 *   ทำไมไม่ใช้ trigger บน audit_logs: API เขียนฐานข้อมูลด้วย service role → audit_logs.actor_id เป็น null เสมอ
 *   ใส่คิวผ่าน queue_telegram_once() (migration 20270107000000) เช็กสวิตช์ on_site_change เอง
 *   คนเดียวกันแก้หมวดเดียวกัน (ค่าตั้งแยกตาม key) ภายใน 10 นาที = แจ้งครั้งเดียว · ส่งแค่ชื่อหมวด/รายการ ไม่ส่งข้อมูลที่แก้
 */

// งานประจำวัน (ตรวจสลิป ส่งของ ตอบรีวิว ฯลฯ) ไม่ใช่ "แก้หน้าเว็บ" → ไม่แจ้ง (มีแจ้งเรื่องของตัวเองอยู่แล้ว)
const DAILY_WORK = new Set([
  'orders', 'order-items', 'payments', 'wallet', 'claims', 'support', 'reviews', 'tax', 'redemptions',
  'game-delivery', 'notifications', 'secretary', 'system', 'retention', 'telegram', 'email',
]);
// ปลายทางที่เป็นแค่การตรวจ/ทดสอบ/ดึงข้อมูล ไม่ได้เปลี่ยนอะไร
const READ_ONLY_ACTIONS = new Set([
  'test', 'recheck', 'sync', 'run', 'reconcile', 'url', 'preview', 'quote', 'lookup', 'read-all', 'resend', 'resend-receipt',
]);

const AREAS: Record<string, string> = {
  settings: 'ตั้งค่าร้าน', products: 'สินค้า', variants: 'แพ็กเกจสินค้า', sections: 'ส่วนหน้าเว็บ',
  permissions: 'สิทธิ์ของตำแหน่ง', staff: 'ทีมงาน', media: 'รูป/สื่อของร้าน', customers: 'บัญชีลูกค้า',
  'line-stickers': 'สินค้า LINE', 'discord-gifts': 'สินค้า Discord', 'game-topup': 'เติมเกม',
  premium: 'แอปพรีเมียม', help: 'คู่มือ', 'site-updates': 'อัปเดตหน้าร้าน', categories: 'หมวดหมู่',
  inventory: 'สต๊อก', 'mail-codes': 'ระบบรับรหัสอีเมล', 'stock-push': 'แจ้งของเข้า',
};
// ตาราง /admin/r/:resource (modules/admin/resources.ts)
const RESOURCES: Record<string, string> = {
  categories: 'หมวดหมู่', coupons: 'คูปอง', promotions: 'โปรโมชัน', banners: 'แบนเนอร์', announcements: 'ประกาศ',
  faqs: 'คำถามที่พบบ่อย', rewards: 'ของรางวัล', membership_plans: 'แพ็กเกจสมาชิก',
};
const ACTIONS: Record<string, string> = {
  ban: 'แบน', unban: 'ปลดแบน', password: 'รีเซ็ตรหัสผ่าน', stars: 'ปรับดาว',
  reseller: 'ตั้งเป็นตัวแทน', status: 'เปลี่ยนสถานะ', toggle: 'เปิด/ปิด', 'stock-counter': 'ตัวนับสต๊อก',
  'void-stock': 'ยกเลิกสต๊อก', avatar: 'รูปโปรไฟล์', markup: 'กำไร', 'planned-price': 'ราคา', 'import-batch': 'นำเข้า',
};
const VERBS: Record<string, string> = { POST: 'เพิ่ม/ทำรายการ', PUT: 'แก้ไข', PATCH: 'แก้ไข', DELETE: 'ลบ' };

/** แปลง route เป็นข้อความ · null = ไม่ต้องแจ้ง — ทดสอบใน site-change.spec.ts */
export function describeSiteChange(method: string, pattern: string, params: Record<string, string>) {
  if (method === 'GET') return null;
  const parts = pattern.split('/').filter(Boolean); // ['admin', 'settings', ':key']
  if (parts[0] !== 'admin' || parts.length < 2) return null;
  const head = parts[1]!;
  const last = parts[parts.length - 1]!;
  if (DAILY_WORK.has(head) || READ_ONLY_ACTIONS.has(last)) return null;
  // ปรับยอดเงินมีข้อความของตัวเองที่บอกชื่อและจำนวน (modules/wallet/topup-alerts.ts)
  if (head === 'customers' && last === 'balance') return null;
  // ค่าตั้ง Telegram เอง/สถานะงานระบบ → ไม่แจ้ง (กันวน)
  if (head === 'settings' && ['telegram', 'monitor_state'].includes(params.key ?? '')) return null;

  const area = head === 'r' ? (RESOURCES[params.resource ?? ''] ?? params.resource ?? 'ข้อมูล') : (AREAS[head] ?? head);
  const action = ACTIONS[last];
  const detail = head === 'settings' && params.key ? params.key : action;
  return {
    group: head === 'r' ? `r:${params.resource}` : head === 'settings' ? `settings:${params.key}` : head,
    text: `${action ? 'แก้ไข' : (VERBS[method] ?? 'แก้ไข')}${area}${detail ? `: ${detail}` : ''}`,
  };
}

/** ใส่คิวแจ้ง (ไม่ให้การแจ้งเตือนพลาดทำให้คำขอของแอดมินล้ม) */
export async function notifySiteChange(input: {
  actorId: string;
  method: string;
  pattern: string;
  params: Record<string, string>;
}) {
  const change = describeSiteChange(input.method, input.pattern, input.params);
  if (!change) return;
  try {
    const { data: who } = await db().rpc('tg_who', { p_user: input.actorId });
    const at = new Date();
    const window = Math.floor(at.getTime() / 600_000); // ช่วง 10 นาที
    const { error } = await db().rpc('queue_telegram_once', {
      p_event: 'site_change',
      p_key: `${input.actorId}:${change.group}:${window}`,
      p_text: [
        '[อัปเดตเว็บ]',
        `โดย: ${String(who ?? input.actorId.slice(0, 8))}`,
        change.text,
        `เวลา: ${at.toLocaleString('en-GB', { timeZone: 'Asia/Bangkok', hour12: false }).replace(',', '')}`,
        '(แก้หมวดเดียวกันต่อเนื่องใน 10 นาที แจ้งครั้งเดียว)',
      ].join('\n'),
    });
    if (error) throw error;
  } catch {
    logger.warn('telegram.site_change_queue_failed');
  }
}
