import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '../../database/supabase.service';
import { lineStickers } from './line-stickers.service';
import { lookupNethinatTheme } from './nethinat.catalog';

// เทสต์: ลูกค้าเปิดชุดแล้ว (quote) ระบบจำจำนวนเหรียญลงคิวตรวจราคา → หน้ารวมขึ้นราคาชุดนั้นได้เลย
//   ← rememberCheckedCoins (line-sticker-price-checks.ts) เรียกจาก lineStickers.quote
vi.mock('../../database/supabase.service', () => ({ db: vi.fn() }));
vi.mock('../channels/channel.service', () => ({ channelService: { assertOn: async () => undefined } }));
vi.mock('../settings/feature-gate', () => ({ assertFeature: async () => undefined, assertOrdersOpen: async () => undefined }));
vi.mock('./line-recipient', async (original) => ({ ...await original<object>(), lineRecipientCapabilities: () => ({ available: true }) }));
vi.mock('./nethinat.catalog', async (original) => ({ ...await original<object>(), lookupNethinatTheme: vi.fn() }));

const THEME = '0a1b2c3d-1111-2222-3333-444455556666';
let upserts: { table: string; row: Record<string, unknown> }[];
let upsertError: unknown;

/** ฐานข้อมูลจำลอง: คืนเรท 85 เหรียญ + มีรหัส Nethinat · เก็บทุก upsert ไว้ตรวจ */
function table(name: string) {
  const rows = () => name === 'line_sticker_rates'
    ? [{ coins: 85, cost_satang: 2700, retail_markup_satang: 1400, reseller_markup_satang: 800, checked_at: new Date().toISOString(),
      previous_cost_satang: null, cost_changed_at: null, pending_retail_satang: null, pending_reseller_satang: null }]
    : name === 'nethinat_credentials' ? [{ id: true }] : [];
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'limit', 'in', 'eq', 'not', 'order', 'ilike']) chain[method] = () => chain;
  chain.upsert = (row: Record<string, unknown>) => {
    upserts.push({ table: name, row });
    return Promise.resolve({ error: upsertError });
  };
  chain.then = (resolve: (value: unknown) => unknown) => resolve({ data: rows(), error: null });
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  upserts = [];
  upsertError = null;
  vi.mocked(db).mockReturnValue({ from: table } as unknown as ReturnType<typeof db>);
  vi.mocked(lookupNethinatTheme).mockResolvedValue({ name: 'ธีมทดสอบ', coins: 85, image_url: null });
});

describe('LINE remembers coins of opened sets', () => {
  it('saves the verified coins so the catalog can show the price', async () => {
    const quote = await lineStickers.quote(null, THEME);
    expect(quote).toMatchObject({ coins: 85, price_satang: 4100 });
    const saved = upserts.filter(u => u.table === 'line_sticker_price_checks');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.row).toMatchObject({ product_code: THEME, coins: 85, name: 'ธีมทดสอบ', status: 'confirmed', lease: null });
    expect(Date.parse(saved[0]!.row.checked_at as string)).toBeGreaterThan(Date.now() - 5_000);
  });

  it('still returns the price when saving fails', async () => {
    upsertError = new Error('db down');
    await expect(lineStickers.quote(null, THEME)).resolves.toMatchObject({ coins: 85, price_satang: 4100 });
  });
});
