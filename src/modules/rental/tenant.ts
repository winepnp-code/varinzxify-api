import { errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

export type TenantPolicy = {
  features: string[];
  valid_until: string | null;
  storage_mb: number;
  ai_daily: number;
};
export async function tenantPolicy() {
  const store = process.env.RENTAL_TENANT;
  if (!store) return null;
  return unwrap(
    await db()
      .from('rental_policy')
      .select('features,valid_until,storage_mb,ai_daily')
      .eq('store_id', store)
      .single(),
  ) as TenantPolicy;
}
const sales = new Set([
  '/orders',
  '/memberships',
  '/premium/buy',
  '/line-stickers/orders',
  '/game-topup/orders',
  '/discord-gifts/orders',
  '/wallet/topups',
  '/wallet/topups/online',
  '/wallet/topups/gift',
]);
function featureFor(path: string) {
  if (path.startsWith('/admin/reports')) return 'reports';
  if (path.endsWith('/reseller')) return 'reseller';
  if (path.startsWith('/admin/secretary') || path === '/secretary/chat' || path === '/secretary/storefront')
    return 'ai';
  if (path.startsWith('/admin/premium') || path === '/premium/buy')
    return 'premium';
  if (path.startsWith('/admin/game-topup') || path === '/game-topup/orders')
    return 'games';
  if (
    path.startsWith('/admin/line-stickers') ||
    path === '/line-stickers/orders'
  )
    return 'line';
}
export async function checkTenantRoute(
  method: string,
  path: string,
  read = tenantPolicy,
) {
  const sale = method === 'POST' && sales.has(path);
  const feature = featureFor(path);
  // ดูออเดอร์เดิม ตรวจชำระ ส่งของ เคลม และคืนเงินยังทำได้แม้ร้านพักรับออเดอร์
  if (!sale && !feature) return;
  const policy = await read();
  if (!policy) return;
  if (sale && !(Date.parse(policy.valid_until ?? '') > Date.now()))
    throw errors.conflict(
      'orders_paused',
      'ร้านพักรับคำสั่งซื้อใหม่ กรุณาติดต่อเจ้าของร้าน',
    );
  if (feature && !policy.features.includes(feature)) throw errors.featureOff();
}
