import { afterEach, describe, expect, it, vi } from 'vitest';

import { askProvider } from './secretary-provider';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('การเชื่อมต่อเลขา', () => {
  it('ส่ง Gemini API key ผ่าน header และอ่านเฉพาะข้อความตอบกลับ', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-key');
    vi.stubEnv('GEMINI_MODEL', 'test-model');
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        candidates: [
          {
            content: {
              parts: [{ thought: true, text: 'hidden' }, { text: 'สวัสดีค่ะ' }],
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(await askProvider('gemini', 'system', 'message')).toBe('สวัสดีค่ะ');
    expect(fetch).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-goog-api-key': 'test-key' }),
      }),
    );
  });

  it('เรียก Ollama ผ่านปลายทางที่ตั้งจากเซิร์ฟเวอร์และคืนค่าว่างเมื่อโควตาเต็ม', async () => {
    vi.stubEnv('OLLAMA_MODEL', 'test-model');
    vi.stubEnv('OLLAMA_URL', 'http://127.0.0.1:11434');
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ message: { content: 'ลองตรวจสถานะคำสั่งซื้อค่ะ' } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    vi.stubGlobal('fetch', fetch);
    expect(await askProvider('ollama', 'system', 'message')).toBe(
      'ลองตรวจสถานะคำสั่งซื้อค่ะ',
    );
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:11434/api/chat',
    );
    expect(await askProvider('ollama', 'system', 'message')).toBeNull();
  });
});
