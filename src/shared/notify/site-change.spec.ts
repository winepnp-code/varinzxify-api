import { describe, expect, it } from 'vitest';

import { describeSiteChange } from './site-change';

/** route หลังบ้าน → ข้อความ [อัปเดตเว็บ] (site-change.ts) */
describe('describeSiteChange', () => {
  it('labels store edits and skips reads, daily work, checks and its own settings', () => {
    expect(describeSiteChange('PUT', '/admin/settings/:key', { key: 'store' })).toEqual({ group: 'settings:store', text: 'แก้ไขตั้งค่าร้าน: store' });
    expect(describeSiteChange('PATCH', '/admin/products/:id', { id: 'x' })).toEqual({ group: 'products', text: 'แก้ไขสินค้า' });
    expect(describeSiteChange('POST', '/admin/r/:resource', { resource: 'coupons' })).toEqual({ group: 'r:coupons', text: 'เพิ่ม/ทำรายการคูปอง' });
    expect(describeSiteChange('DELETE', '/admin/r/:resource/:id', { resource: 'banners', id: '1' })!.text).toBe('ลบแบนเนอร์');
    expect(describeSiteChange('POST', '/admin/customers/:id/ban', { id: 'u' })!.text).toBe('แก้ไขบัญชีลูกค้า: แบน');
    // ปรับยอดเงินแจ้งแยกพร้อมจำนวน (modules/wallet/topup-alerts.ts)
    expect(describeSiteChange('POST', '/admin/customers/:id/balance', { id: 'u' })).toBeNull();
    expect(describeSiteChange('GET', '/admin/settings/:key', { key: 'store' })).toBeNull();
    expect(describeSiteChange('PUT', '/admin/settings/:key', { key: 'telegram' })).toBeNull();
    expect(describeSiteChange('POST', '/admin/payments/slips/review', {})).toBeNull();
    expect(describeSiteChange('POST', '/admin/telegram/test', {})).toBeNull();
    expect(describeSiteChange('POST', '/admin/line-stickers/orders/:id/recheck', { id: '1' })).toBeNull();
    expect(describeSiteChange('POST', '/cart/items', {})).toBeNull();
  });
});
