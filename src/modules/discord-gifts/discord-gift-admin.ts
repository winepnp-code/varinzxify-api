import { z } from 'zod';

import { type Actor, requirePermission } from '../../common/guards/actor.guard';
import { AppError, errors, unwrap } from '../../common/http/http';
import { requireEnv } from '../../config/env.validation';
import { db } from '../../database/supabase.service';
import { invalidate } from '../../shared/cache/cache';
import { encryptSecret } from '../../shared/security/services/crypto.service';
import { DISCORD_ENABLED_CACHE, discordGiftConfig, discordGiftEnabled } from './discord-gift-config';
import { DISCORD_KINDS, type DiscordKind, lastCatalogCheck, searchFilter } from './discord-gift-catalog';
import { complete, type Job, jobs, orderStatus, settle } from './discord-gift-delivery';
import { partnerBalance, PartnerError } from './discord-gift-partner';

/** หลังบ้าน /admin/discord-gifts: การเชื่อมต่อ · ราคาตามระดับ · ราคา/ซ่อนรายชิ้น · คิวส่ง */
const PAGE_SIZE = 40;
const money = z.number().int().positive().max(100_000_000);
const connectionInput = z.object({
  api_key: z.string().trim().regex(/^dg_live_[A-Za-z0-9]{16,200}$/, 'API Key ต้องขึ้นต้นด้วย dg_live_').optional(),
  webhook_secret: z.string().trim().min(16).max(256).regex(/^[A-Za-z0-9_-]+$/).optional(),
  enabled: z.boolean().optional(),
});
const tiersInput = z.object({ tiers: z.array(z.object({
  scope: z.enum(['single', 'bundle']), reference_satang: money, sale_satang: money.nullable(),
  reseller_satang: money.nullable(), active: z.boolean(),
})).min(1).max(100) });
// tier = ใช้ราคาตามระดับ · own = ราคาเฉพาะชิ้นนี้ · hidden = ไม่ขายชิ้นนี้
const productInput = z.object({ sku: z.string().regex(/^\d{1,24}$/), mode: z.enum(['tier', 'own', 'hidden']), sale_satang: money.optional() });
const adminQuery = z.object({
  q: z.string().trim().max(100).catch('').default(''),
  kind: z.enum(DISCORD_KINDS).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(999).catch(1).default(1),
});

type Tier = { scope: 'single' | 'bundle'; reference_satang: number; cost_satang: number; retail_satang: number | null;
  items: number; auto_satang: number; sale_satang: number | null;
  auto_reseller_satang: number; reseller_satang: number | null; active: boolean };
type AdminProduct = { sku: string; kind: DiscordKind; name: string; category: string | null; image_url: string | null;
  reference_satang: number | null; cost_satang: number; sale_satang: number | null; active: boolean; hidden: boolean; listed: boolean;
  price_satang: number | null; reseller_satang: number | null };
type QueueRow = Pick<Job, 'order_id' | 'sku' | 'status' | 'reason' | 'attempts' | 'created_at'>;

function requireOwner(actor: Actor | null) {
  const owner = requirePermission(actor, 'settings.manage');
  if (!owner.roles.includes('super_admin')) throw errors.forbidden();
  return owner;
}

const readTiers = async () => unwrap<Tier[]>(await db().rpc('discord_gift_tier_summary'));

async function findJob(id: string) {
  if (!z.uuid().safeParse(id).success) throw errors.notFound('คำสั่งซื้อ');
  const [job] = unwrap<Job[]>(await jobs().select('*').eq('order_id', id).limit(1));
  if (!job) throw errors.notFound('คำสั่งซื้อ');
  return job;
}

export const discordGiftAdmin = {
  async overview(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const { q, kind, page } = adminQuery.parse(input);
    let query = db().from('discord_gift_shop')
      .select('sku,kind,name,category,image_url,reference_satang,cost_satang,sale_satang,active,hidden,listed,price_satang,reseller_satang', { count: 'exact' });
    if (kind) query = query.eq('kind', kind);
    const filter = searchFilter(q);
    if (filter) query = query.or(filter);
    const from = (page - 1) * PAGE_SIZE;
    const config = await discordGiftConfig();
    const [enabled, catalog, queue, tiers, checkedAt, balance] = await Promise.all([
      discordGiftEnabled(),
      query.order('position').order('sku').range(from, from + PAGE_SIZE - 1),
      jobs().select('order_id,sku,status,reason,attempts,created_at').order('created_at', { ascending: false }).limit(40),
      readTiers(), lastCatalogCheck(),
      config.apiKey ? partnerBalance().catch(() => null) : null,
    ]);
    const total = catalog.count ?? 0;
    return { enabled, configured: Boolean(config.apiKey), webhook_configured: Boolean(config.webhookSecret),
      balance, checked_at: checkedAt, tiers, queue: unwrap<QueueRow[]>(queue),
      catalog: catalog.error?.code === 'PGRST103' ? [] : unwrap<AdminProduct[]>(catalog),
      page, total, total_pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) };
  },

  /** บันทึกคีย์/สวิตช์เปิดร้าน (ผู้ดูแลสูงสุด) — ลองคีย์กับผู้ให้บริการก่อนบันทึก */
  async saveConnection(actor: Actor | null, input: unknown) {
    const owner = requireOwner(actor);
    const parsed = connectionInput.safeParse(input);
    if (!parsed.success) throw errors.badRequest('รูปแบบ API Key หรือ Webhook Secret ไม่ถูกต้อง');
    const { api_key, webhook_secret, enabled } = parsed.data;
    if (api_key) {
      await partnerBalance(api_key).catch((error) => {
        if (error instanceof PartnerError && [401, 403].includes(error.status)) {
          throw errors.unprocessable('discord_gift_key_rejected', `ผู้ให้บริการไม่รับคีย์นี้ (${error.code}) ตรวจ API Key และ IP Whitelist`);
        }
        throw new AppError(502, 'discord_gift_unreachable', 'ติดต่อผู้ให้บริการไม่สำเร็จ ยังไม่ได้บันทึก กรุณาลองใหม่');
      });
    }
    const current = await discordGiftConfig();
    if (enabled && !api_key && !current.apiKey) throw errors.conflict('discord_gift_unconfigured', 'บันทึก API Key ก่อนเปิดหน้าร้าน');
    const secret = (value: string) => encryptSecret(value, requireEnv('INVENTORY_ENCRYPTION_KEY'));
    unwrap(await db().from('discord_gift_connection').upsert({
      id: true, enabled: enabled ?? current.enabled, updated_by: owner.userId, updated_at: new Date().toISOString(),
      ...(api_key ? { api_key_enc: secret(api_key) } : {}),
      ...(webhook_secret ? { webhook_secret_enc: secret(webhook_secret) } : {}),
    }).select('id'));
    await invalidate(DISCORD_ENABLED_CACHE);
    return { enabled: await discordGiftEnabled() };
  },

  /** ราคาขายตามระดับราคา Discord — ช่องว่าง = ราคาอัตโนมัติตามทุน · ปลีก/ส่งต่ำกว่าทุนไม่ได้ และราคาส่งต้องไม่เกินราคาปลีก */
  async saveTiers(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const { tiers } = tiersInput.parse(input);
    const known = new Map((await readTiers()).map(tier => [`${tier.scope}:${tier.reference_satang}`, tier]));
    for (const tier of tiers) {
      const current = known.get(`${tier.scope}:${tier.reference_satang}`);
      if (!current) throw errors.notFound('ระดับราคานี้');
      if (tier.active && tier.sale_satang !== null && tier.sale_satang < current.cost_satang) {
        throw errors.badRequest(`ระดับ ${tier.reference_satang / 100} บาท ต้องตั้งราคาขายไม่ต่ำกว่าทุน ${current.cost_satang / 100} บาท`);
      }
      if (tier.active && tier.reseller_satang !== null
        && (tier.reseller_satang < current.cost_satang || tier.reseller_satang > (tier.sale_satang ?? current.auto_satang))) {
        throw errors.badRequest(`ระดับ ${tier.reference_satang / 100} บาท ราคาส่งต้องไม่ต่ำกว่าทุนและไม่เกินราคาปลีก`);
      }
    }
    const now = new Date().toISOString();
    unwrap(await db().from('discord_gift_tiers').upsert(tiers.map(tier => ({ ...tier, updated_at: now })),
      { onConflict: 'scope,reference_satang' }).select('scope'));
    return { ok: true };
  },

  async saveProduct(actor: Actor | null, input: unknown) {
    requirePermission(actor, 'settings.manage');
    const { sku, mode, sale_satang } = productInput.parse(input);
    const [current] = unwrap<{ cost_satang: number }[]>(await db().from('discord_gift_catalog').select('cost_satang').eq('sku', sku).limit(1));
    if (!current) throw errors.notFound('สินค้า Discord Gift');
    if (mode === 'own' && (sale_satang ?? 0) < current.cost_satang) throw errors.badRequest('ราคาขายต่ำกว่าต้นทุนล่าสุด');
    unwrap(await db().from('discord_gift_catalog').update({ active: mode === 'own', hidden: mode === 'hidden',
      ...(mode === 'own' ? { sale_satang } : {}) }).eq('sku', sku).select('sku'));
    return { ok: true };
  },

  async recheck(actor: Actor | null, id: string) {
    requirePermission(actor, 'settings.manage');
    const job = await findJob(id);
    if (job.status === 'succeeded' || job.status === 'refunded') return { updated: false };
    try {
      return { updated: await complete(job, await orderStatus(job), null) };
    } catch (error) {
      if (error instanceof PartnerError && error.status === 404) {
        throw errors.conflict('discord_gift_review', 'ผู้ให้บริการไม่มีบิลนี้ กด "คืนเงินลูกค้า" ได้เลย');
      }
      throw error;
    }
  },

  /** คืนเงินรายการรอตรวจสอบ — ทำได้เฉพาะเมื่อผู้ให้บริการยืนยันว่าไม่มีบิล (กันคืนเงินทั้งที่ของส่งแล้ว) */
  async refund(actor: Actor | null, id: string) {
    requirePermission(actor, 'settings.manage');
    const job = await findJob(id);
    if (job.status !== 'review') throw errors.conflict('discord_gift_not_review', 'คืนเงินได้เฉพาะรายการที่รอตรวจสอบ');
    try {
      await complete(job, await orderStatus(job), null);
    } catch (error) {
      if (!(error instanceof PartnerError && error.status === 404 && error.code === 'ORDER_NOT_FOUND' && !job.provider_order)) throw error;
      return { refunded: await settle(job, 'refunded', null, null, 'provider_not_found', null) };
    }
    const after = await findJob(id);
    if (after.status === 'refunded') return { refunded: true };
    throw errors.conflict('discord_gift_exists', after.status === 'succeeded'
      ? 'ผู้ให้บริการส่งของแล้ว ลูกค้าได้รับลิงก์เรียบร้อย ไม่ต้องคืนเงิน'
      : 'ผู้ให้บริการยังมีบิลนี้อยู่ ให้ผู้ให้บริการคืนเครดิตก่อน ระบบจะคืนเงินลูกค้าให้เอง');
  },
};
