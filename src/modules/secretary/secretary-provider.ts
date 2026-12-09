import { z } from 'zod';

export const providers = ['guide', 'gemini', 'ollama'] as const;
export type Provider = (typeof providers)[number];

const geminiResult = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({
          parts: z.array(
            z.object({
              text: z.string().optional(),
              thought: z.boolean().optional(),
            }),
          ),
        }),
      }),
    )
    .optional(),
});
const ollamaResult = z.object({ message: z.object({ content: z.string() }) });

export function providerStatus() {
  return {
    guide: true,
    gemini: Boolean(
      process.env.GEMINI_API_KEY?.trim() && process.env.GEMINI_MODEL?.trim(),
    ),
    ollama: Boolean(process.env.OLLAMA_MODEL?.trim()),
  };
}

// เชื่อมจาก API เท่านั้น ชื่อโมเดลและปลายทางมาจากค่าบนเซิร์ฟเวอร์
export async function askProvider(
  provider: Exclude<Provider, 'guide'>,
  system: string,
  text: string,
) {
  const gemini = provider === 'gemini';
  const model = gemini
    ? process.env.GEMINI_MODEL?.trim()
    : process.env.OLLAMA_MODEL?.trim();
  if (!model || !providerStatus()[provider]) return null;
  const url = gemini
    ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
    : new URL('/api/chat', process.env.OLLAMA_URL || 'http://127.0.0.1:11434');
  const body = gemini
    ? {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ parts: [{ text }] }],
        generationConfig: { maxOutputTokens: 768 },
      }
    : {
        model,
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: text },
        ],
        options: { num_predict: 768 },
      };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (gemini) headers['x-goog-api-key'] = process.env.GEMINI_API_KEY!.trim();
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  const result: unknown = await response.json();
  const answer = gemini
    ? geminiResult
        .parse(result)
        .candidates?.[0]?.content.parts.filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join('\n')
    : ollamaResult.parse(result).message.content;
  return answer?.trim().slice(0, 4_000) || null;
}
