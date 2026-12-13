import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '../../database/supabase.service';
import { runLineStickerDelivery } from './line-sticker-delivery';
import { nethinatRequest } from './nethinat.connection';

vi.mock('../../config/env.validation', () => ({ requireEnv: () => 'test' }));
vi.mock('../../database/supabase.service', () => ({ db: vi.fn() }));
vi.mock('../../shared/security/services/crypto.service', () => ({ decryptSecret: () => 'line-recipient' }));
vi.mock('./nethinat.connection', () => ({ nethinatKey: async () => 'test-key', nethinatRequest: vi.fn() }));

const rpc = vi.fn();
const orderId = 'a1b2a000-0000-4000-8000-000000000001';
const partnerRef = `VZX-LINE-${orderId}`;
const job = {
  order_id: orderId,
  product_code: '37730',
  recipient_enc: 'encrypted',
  claim_token: 'claim',
  submitted_at: null,
  created_at: '',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db).mockReturnValue({ rpc } as unknown as ReturnType<typeof db>);
  rpc.mockResolvedValue({ data: true, error: null });
  rpc.mockResolvedValueOnce({ data: [{ ...job, created_at: new Date().toISOString() }], error: null });
});

describe('LINE sticker delivery', () => {
  it.each([
    [400, { code: 'LINE_ID_SEARCH_DISABLED' }, 'refunded'],
    [402, { code: 'INSUFFICIENT_BALANCE' }, 'refunded'],
    [404, { code: 'PRODUCT_NOT_FOUND' }, 'refunded'],
    [422, { code: 'DELIVERY_FAILED_REFUNDED', refunded: true, partnerRef }, 'refunded'],
    [422, { code: 'DELIVERY_FAILED_REFUNDED', partnerRef }, 'processing'],
    [422, { code: 'DELIVERY_PENDING_VERIFICATION', ambiguous: true, refunded: false, partnerRef }, 'processing'],
    [502, { code: 'UNKNOWN' }, 'processing'],
  ])('settles initial reply %s %j as %s', async (status, body, outcome) => {
    vi.mocked(nethinatRequest).mockResolvedValueOnce(Response.json({ ok: false, ...body }, { status }));

    await runLineStickerDelivery(orderId);

    expect(nethinatRequest).toHaveBeenCalledWith('order', {
      shop_id: 'stickershop', product_id: '37730', recipient: 'line-recipient', partner_ref: partnerRef,
    }, 'test-key');
    expect(rpc).toHaveBeenLastCalledWith('settle_line_sticker', expect.objectContaining({ p_status: outcome }));
  });

  it.each([
    [200, { ok: true, status: 'completed', partnerRef }, 'succeeded'],
    [200, { ok: true, status: 'failed', refunded: true, partnerRef }, 'refunded'],
    [404, { ok: false, code: 'ORDER_NOT_FOUND' }, 'processing'],
    [403, { ok: false, code: 'IP_NOT_WHITELISTED' }, 'review'],
    [200, { ok: true, status: 'completed', partnerRef: 'another-order' }, 'review'],
  ])('polls the original reference and settles status reply %s %j as %s', async (status, body, outcome) => {
    const submittedAt = new Date().toISOString();
    rpc.mockReset().mockResolvedValue({ data: true, error: null });
    rpc.mockResolvedValueOnce({ data: [{ ...job, created_at: submittedAt, submitted_at: submittedAt }], error: null });
    vi.mocked(nethinatRequest).mockResolvedValueOnce(Response.json(body, { status }));

    await runLineStickerDelivery(orderId);

    expect(nethinatRequest).toHaveBeenCalledExactlyOnceWith('order_status', { partner_ref: partnerRef });
    expect(rpc).toHaveBeenLastCalledWith('settle_line_sticker', expect.objectContaining({ p_status: outcome }));
  });
});
