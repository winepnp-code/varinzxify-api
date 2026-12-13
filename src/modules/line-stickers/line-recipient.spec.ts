import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkedLineRecipient, verifyLineRecipient } from './line-recipient';

const userId = 'a1b2a000-0000-4000-8000-000000000001';
const url = 'https://verifier.test/check';
const recipient = 'https://line.me/ti/p/FixtureRecipient';
const input = { product_code: '37730', method: 'link', recipient };
const profile = { eligible: true, display_name: 'ชื่อจริงจากผู้ให้บริการ', delivery_recipient: recipient };

beforeEach(() => {
  vi.stubEnv('LINE_RECIPIENT_VERIFY_URL', url);
  vi.stubEnv('LINE_RECIPIENT_VERIFY_TOKEN', 'test-verifier-token');
  vi.stubEnv('LINE_RECIPIENT_CONTACT_BOT_URL', '');
  vi.stubEnv('INVENTORY_ENCRYPTION_KEY', Buffer.alloc(32, 11).toString('base64'));
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('LINE recipient check', () => {
  it('normalizes an app QR then issues a product- and account-bound token that expires after 10 minutes', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 13));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...profile, picture_url: 'https://profile.line-scdn.net/avatar' }));
    const result = await verifyLineRecipient(userId, { ...input, recipient: 'line://ti/p/FixtureRecipient' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({
      headers: { Authorization: 'Bearer test-verifier-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ shop_id: 'stickershop', ...input }), redirect: 'error',
    }));
    expect(result).toMatchObject({ display_name: profile.display_name, picture_url: 'https://profile.line-scdn.net/avatar' });
    expect(result.recipient_token).not.toContain('FixtureRecipient');
    expect(checkedLineRecipient(userId, input.product_code, result.recipient_token)).toBe(recipient);
    expect(() => checkedLineRecipient(userId, input.product_code, result.recipient_token + ':extra')).toThrow();
    now.mockReturnValue(Date.parse(result.expires_at));
    expect(() => checkedLineRecipient(userId, input.product_code, result.recipient_token)).toThrow();
  });

  it('rejects invalid friend links and gated contact codes before calling the provider', async () => {
    await expect(verifyLineRecipient(userId, { ...input, recipient: 'https://line.me.example/ti/p/Aaa' })).rejects.toMatchObject({ status: 400 });
    await expect(verifyLineRecipient(userId, { ...input, method: 'contact', recipient: 'C1234' })).rejects.toMatchObject({ status: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('resolves a contact code only when its matching bot and authorized verifier are configured', async () => {
    vi.stubEnv('LINE_RECIPIENT_CONTACT_BOT_URL', 'https://lin.ee/TestBot');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...profile, picture_url: 'https://example.org/tracker.png' }));
    const result = await verifyLineRecipient(userId, { ...input, method: 'contact', recipient: 'C1234' });
    expect(result.picture_url).toBeNull();
    expect(checkedLineRecipient(userId, input.product_code, result.recipient_token)).toBe(recipient);
  });

  it('does not verify an ineligible profile, a different destination, or an unavailable provider', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ eligible: false }))
      .mockResolvedValueOnce(Response.json({ ...profile, delivery_recipient: 'https://line.me/ti/p/Other' }))
      .mockRejectedValueOnce(new Error('timeout'));
    await expect(verifyLineRecipient(userId, input)).rejects.toMatchObject({ code: 'line_recipient_not_eligible' });
    await expect(verifyLineRecipient(userId, input)).rejects.toMatchObject({ code: 'line_recipient_unavailable' });
    await expect(verifyLineRecipient(userId, input)).rejects.toMatchObject({ code: 'line_recipient_unavailable' });
  });
});
