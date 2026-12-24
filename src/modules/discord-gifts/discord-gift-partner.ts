import { z } from 'zod';

import { errors } from '../../common/http/http';
import { discordGiftConfig } from './discord-gift-config';

/** ตัวเรียก Partner API ของ Nethinat Discord Gift (คู่มือ https://decor.nethinatservice.com/api-docs) — ฝั่ง API เท่านั้น */
const origin = 'https://api-discordgift.nethinatservice.com';

export class PartnerError extends Error {
  constructor(readonly status: number, readonly code: string) { super('discord_gift_partner_error'); }
}

export async function partner(path: string, body?: object, apiKey?: string) {
  const key = apiKey ?? (await discordGiftConfig()).apiKey;
  if (!key) throw errors.conflict('discord_gift_unconfigured', 'ยังไม่ได้เชื่อมต่อ Discord Gift');
  const response = await fetch(`${origin}${path}`, {
    method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(body ? 20_000 : 10_000),
    headers: { 'X-API-Key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok || value?.ok !== true) throw new PartnerError(response.status, String(value?.code ?? 'invalid_response'));
  return value as unknown;
}

const balanceSchema = z.object({ balance: z.number(), workerOnline: z.boolean() });

/** เครดิตตัวแทน + บอทส่งของออนไลน์ไหม */
export async function partnerBalance(apiKey?: string) {
  return balanceSchema.parse(await partner('/partner/balance', undefined, apiKey));
}
