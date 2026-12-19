import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '../../database/supabase.service';
import { lineStickers } from './line-stickers.service';
import { browseNethinatExtra } from './nethinat.catalog';
import { readNethinatBalance, syncNethinatRates } from './nethinat.connection';

// เทสต์: หน้าร้านดึงทุนใหม่จาก Nethinat เองเมื่อทุนหมดอายุ (loadRates ใน line-stickers.service.ts) ไม่ต้องรอ cron
vi.mock('../../database/supabase.service', () => ({ db: vi.fn() }));
vi.mock('../channels/channel.service', () => ({ channelService: { assertOn: async () => undefined } }));
vi.mock('../settings/settings.service', () => ({ settingsService: { getPublic: async () => ({}) } }));
vi.mock('./line-recipient', async (original) => ({ ...await original<object>(), lineRecipientCapabilities: () => ({ available: true }) }));
vi.mock('./nethinat.connection', () => ({ readNethinatBalance: vi.fn(), syncNethinatRates: vi.fn(), queueNethinatBalanceAlert: vi.fn() }));
vi.mock('./nethinat.catalog', async (original) => ({ ...await original<object>(), browseNethinatExtra: vi.fn() }));

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
let rate: Record<string, unknown>;

/** ฐานข้อมูลจำลอง: คืนค่าตามตาราง ทุก method ต่อกันได้ และ await ได้ */
function table(name: string) {
  const rows = () => name === 'line_sticker_rates' ? [{ ...rate }] : name === 'nethinat_credentials' ? [{ id: true }] : [];
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'limit', 'in', 'eq', 'not', 'order', 'ilike']) chain[method] = () => chain;
  chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: rows(), error: null });
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  rate = { coins: 85, cost_satang: 2700, retail_markup_satang: 1400, reseller_markup_satang: 800, checked_at: minutesAgo(30),
    previous_cost_satang: null, cost_changed_at: null, pending_retail_satang: null, pending_reseller_satang: null };
  vi.mocked(db).mockReturnValue({ from: table } as unknown as ReturnType<typeof db>);
  vi.mocked(browseNethinatExtra).mockResolvedValue([
    { id: '52841', name: 'Song', author: 'Artist', coins: 85, image_url: null, preview_url: null },
  ] as unknown as Awaited<ReturnType<typeof browseNethinatExtra>>);
  vi.mocked(readNethinatBalance).mockResolvedValue({ balance: 500, currency: 'THB', rates: [{ coins: 85, cost_satang: 2700 }] });
  vi.mocked(syncNethinatRates).mockImplementation(async () => { rate.checked_at = new Date().toISOString(); });
});

describe('LINE rates on demand', () => {
  it('refreshes an expired cost before pricing the storefront', async () => {
    const result = await lineStickers.melodies(null);
    expect(readNethinatBalance).toHaveBeenCalledTimes(1);
    expect(result.products[0]).toMatchObject({ price_status: 'priced', price_satang: 4100 });
  });

  it('keeps fresh costs without calling Nethinat', async () => {
    rate.checked_at = minutesAgo(1);
    const result = await lineStickers.melodies(null);
    expect(readNethinatBalance).not.toHaveBeenCalled();
    expect(result.products[0]).toMatchObject({ price_status: 'priced', price_satang: 4100 });
  });
});
