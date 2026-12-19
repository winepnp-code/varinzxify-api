import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  findTelegramChats,
  removeTelegramToken,
  saveTelegramToken,
  sendTelegram,
  telegramTokenStatus,
} from './telegram';

const fake = vi.hoisted(() => ({
  env: {
    INVENTORY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    TELEGRAM_BOT_TOKEN: '123:TEST_ENVIRONMENT_TOKEN_0000',
  },
  stored: null as { encrypted_token: string } | null,
  write: vi.fn(),
}));

vi.mock('../../config/env.validation', () => ({
  env: () => fake.env,
  requireEnv: (key: keyof typeof fake.env) => fake.env[key],
}));
vi.mock('../../database/supabase.service', () => ({
  db: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: fake.stored ? { value: fake.stored } : null,
            error: null,
          }),
        }),
      }),
      delete: () => ({
        eq: async () => {
          fake.stored = null;
          return { error: null };
        },
      }),
      upsert: fake.write.mockImplementation(({ value }) => ({
        select: () => ({
          single: async () => {
            fake.stored = value;
            return { data: { key: 'telegram_bot_credentials' }, error: null };
          },
        }),
      })),
    }),
  }),
}));

const token = '456:TEST_BOT_TOKEN_NOT_REAL_0000';
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  fake.stored = null;
  fake.write.mockClear();
  request.mockReset();
  vi.stubGlobal('fetch', request);
});

afterEach(() => vi.unstubAllGlobals());

describe('Telegram credentials', () => {
  it('validates and stores an encrypted token, then prefers it to the environment token', async () => {
    request
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    expect(await telegramTokenStatus()).toEqual({
      source: 'environment',
      canStore: true,
      bot: null,
    });
    expect(await saveTelegramToken({ token }, 'operator')).toEqual({
      source: 'admin',
      canStore: true,
      bot: null,
    });
    expect(fake.write).toHaveBeenCalledWith(
      expect.objectContaining({
        value: { encrypted_token: expect.stringMatching(/^v1:/) },
        is_public: false,
      }),
    );
    expect(JSON.stringify(fake.stored)).not.toContain(token);
    expect(
      String(request.mock.calls[0]?.[0]).endsWith(`bot${token}/getMe`),
    ).toBe(true);
    await sendTelegram('test', { chatId: '-123' });
    expect(
      String(request.mock.calls[1]?.[0]).endsWith(`bot${token}/sendMessage`),
    ).toBe(true);
  });

  it('keeps the previous token when Telegram rejects a replacement', async () => {
    fake.stored = { encrypted_token: 'previous' };
    request.mockResolvedValueOnce(
      Response.json({ ok: false, description: token }, { status: 401 }),
    );
    await expect(saveTelegramToken({ token }, 'operator')).rejects.toThrow(
      'Telegram ตรวจสอบบอตไม่สำเร็จ',
    );
    expect(fake.write).not.toHaveBeenCalled();
    expect(fake.stored.encrypted_token).toBe('previous');
  });

  it('remembers the bot name, lists recent chats newest first, and removes the stored token', async () => {
    request.mockResolvedValueOnce(Response.json({ ok: true, result: { username: 'ShopAlertBot' } }));
    expect((await saveTelegramToken({ token }, 'operator')).bot).toBe('ShopAlertBot');
    expect(await telegramTokenStatus()).toEqual({ source: 'admin', canStore: true, bot: 'ShopAlertBot' });

    request.mockResolvedValueOnce(Response.json({ ok: true, result: [
      { message: { chat: { id: -1001, type: 'supergroup', title: 'ร้านเก่า' }, text: 'ความลับ' } },
      { my_chat_member: { chat: { id: -1002, type: 'group', title: 'แจ้งเตือนร้าน' } } },
      { message: { chat: { id: 77, type: 'private', first_name: 'Owner' } } },
      { message: { chat: { id: -1001, type: 'supergroup', title: 'ร้านเก่า' } } },
    ] }));
    const chats = await findTelegramChats();
    expect(chats).toEqual([
      { id: '-1001', title: 'ร้านเก่า', type: 'supergroup' },
      { id: '77', title: 'Owner', type: 'private' },
      { id: '-1002', title: 'แจ้งเตือนร้าน', type: 'group' },
    ]);
    expect(JSON.stringify(chats)).not.toContain('ความลับ');
    expect(String(request.mock.calls[1]?.[0]).endsWith(`bot${token}/getUpdates`)).toBe(true);

    // webhook ของระบบอื่นค้างอยู่ → บอกให้กรอกเอง
    request.mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 }));
    await expect(findTelegramChats()).rejects.toThrow('webhook');

    expect(await removeTelegramToken()).toEqual({ source: 'environment', canStore: true, bot: null });
  });
});
