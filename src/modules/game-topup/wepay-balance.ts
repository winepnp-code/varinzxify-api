/**
 * แจ้งเตือนยอดเงินในบัญชี wePAY ต่ำ — cron /api/cron/wepay-balance ทุกชั่วโมง (vercel.json · jobs/index.ts)
 *   ยอดใช้ได้ (available) < ค่าตั้ง game_topup.low_balance_baht → แจ้งทีม orders.manage ในเว็บ + Telegram (สวิตช์ on_wepay_balance)
 *   แจ้งไม่เกินวันละ 1 ครั้ง (ดูจากแจ้งเตือน type wepay_balance ใน 24 ชม.) · ตั้ง 0 = ไม่แจ้ง · ยังไม่ตั้งการเชื่อมต่อ = ข้าม
 * ยอดไม่พอ = งานเติมเกมใหม่จะค้างตรวจ (รหัส 30005/30006) จึงควรเติมเงิน wePAY ก่อนหมด
 */
import { db } from '../../database/supabase.service';

import { gameTopupSettings } from './game-topup.rules';
import { wepay } from './wepay.client';
import { wepayCredentials } from './wepay.credentials';

const DAY_MS = 86_400_000;

export async function runWepayBalance() {
  const { low_balance_baht: limit } = await gameTopupSettings();
  if (limit <= 0) return { checked: false, reason: 'off' };
  if (!(await wepayCredentials().catch(() => null)))
    return { checked: false, reason: 'not_configured' };

  const balance = (await wepay.balance()).available;
  if (balance >= limit) return { checked: true, balance, alerted: false };

  // แจ้งไปแล้วใน 24 ชม. (ในเว็บ หรือ Telegram) → ไม่ซ้ำ
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const [{ count: inApp }, { count: tg }] = await Promise.all([
    db().from('notifications').select('id', { count: 'exact', head: true }).eq('type', 'wepay_balance').gte('created_at', since),
    db()
      .from('outbox')
      .select('id', { count: 'exact', head: true })
      .eq('kind', 'telegram')
      .eq('payload->>event', 'wepay_balance')
      .gte('created_at', since),
  ]);
  if (inApp || tg) return { checked: true, balance, alerted: false };

  const baht = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const title = `ยอดเงิน wePAY เหลือ ฿${baht(balance)}`;
  const body = `ต่ำกว่าที่ตั้งไว้ ฿${baht(limit)} · เติมเงินบัญชี wePAY ก่อนหมด ไม่งั้นรายการใหม่จะค้างตรวจ`;

  // ทีมที่ดูแลคำสั่งซื้อ (orders.manage) — แบบเดียวกับแจ้งงานค้างตรวจใน migration 20270103000000
  const { data: roles } = await db()
    .from('role_permissions')
    .select('role_code')
    .eq('permission_code', 'orders.manage');
  const codes = ((roles ?? []) as { role_code: string }[]).map((r) => r.role_code);
  const { data: staff } = codes.length
    ? await db().from('user_roles').select('user_id').in('role_code', codes)
    : { data: [] };
  const users = [...new Set(((staff ?? []) as { user_id: string }[]).map((s) => s.user_id))];
  if (users.length)
    await db()
      .from('notifications')
      .insert(users.map((user_id) => ({ user_id, type: 'wepay_balance', title, body, link: '/admin/game-topup' })));
  await db().rpc('queue_telegram', { p_event: 'wepay_balance', p_text: `💸 ${title} · ${body}` });
  return { checked: true, balance, alerted: true };
}
