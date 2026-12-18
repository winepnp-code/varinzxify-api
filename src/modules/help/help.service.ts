import { z } from 'zod';

import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

import {
  type HelpBlock,
  helpArticleInput,
  helpAudience,
} from './dtos/help.dto';

/**
 * บทความคู่มือที่ร้านเขียนเพิ่มเอง (ตาราง help_articles)
 * หน้าเว็บรวมกับคู่มือในโค้ด: varinzxify-client/src/content/guides/ → หน้า /help และ /admin/help
 */
export type HelpArticle = {
  id: string;
  slug: string;
  audience: 'admin' | 'customer';
  topic: string;
  title: string;
  summary: string;
  keywords: string[];
  blocks: HelpBlock[];
  status: 'draft' | 'published';
  sort: number;
  updated_at: string;
};

const COLUMNS =
  'id, slug, audience, topic, title, summary, keywords, blocks, status, sort, updated_at';
const idSchema = z.uuid();

/** ทีมงานหลังบ้าน = มีสิทธิ์อย่างน้อย 1 ข้อ และผ่าน 2FA แล้ว */
const isStaff = (actor: Actor | null) =>
  !!actor && !actor.mfaRequired && actor.permissions.size > 0;

export const helpService = {
  /** บทความที่เผยแพร่แล้ว · ลูกค้า = ใครก็อ่านได้ · แอดมิน = ทีมงานเท่านั้น */
  async listPublished(actor: Actor | null, rawAudience: string | undefined) {
    const audience = helpAudience.catch('customer').parse(rawAudience);
    if (audience === 'admin') {
      requireActor(actor);
      if (!isStaff(actor)) throw errors.forbidden();
    }
    return unwrap(
      await db()
        .from('help_articles')
        .select(COLUMNS)
        .eq('audience', audience)
        .eq('status', 'published')
        .order('sort')
        .order('title')
        .limit(200),
    ) as HelpArticle[];
  },

  /** หลังบ้าน: ทุกบทความรวมฉบับร่าง (/admin/help/articles) */
  async listAll(actor: Actor | null) {
    requirePermission(actor, 'content.manage');
    return unwrap(
      await db()
        .from('help_articles')
        .select(COLUMNS)
        .order('audience')
        .order('sort')
        .order('title')
        .limit(500),
    ) as HelpArticle[];
  },

  async get(actor: Actor | null, rawId: string) {
    requirePermission(actor, 'content.manage');
    const id = idSchema.safeParse(rawId);
    if (!id.success) throw errors.notFound('บทความ');
    // unwrap() ตอบ 404 เองเมื่อไม่พบแถว
    return unwrap(
      await db()
        .from('help_articles')
        .select(COLUMNS)
        .eq('id', id.data)
        .maybeSingle(),
      'บทความ',
    ) as HelpArticle;
  },

  async create(actor: Actor | null, body: unknown) {
    const a = requirePermission(actor, 'content.manage');
    const input = parse(body);
    await assertSlugFree(input.slug);
    return unwrap(
      await db()
        .from('help_articles')
        .insert({ ...input, updated_by: a.userId })
        .select(COLUMNS)
        .single(),
    ) as HelpArticle;
  },

  async update(actor: Actor | null, rawId: string, body: unknown) {
    const a = requirePermission(actor, 'content.manage');
    const current = await helpService.get(actor, rawId);
    const input = parse(body);
    if (input.slug !== current.slug) await assertSlugFree(input.slug);
    return unwrap(
      await db()
        .from('help_articles')
        .update({ ...input, updated_by: a.userId })
        .eq('id', current.id)
        .select(COLUMNS)
        .single(),
    ) as HelpArticle;
  },

  async remove(actor: Actor | null, rawId: string) {
    const current = await helpService.get(actor, rawId);
    const { error } = await db()
      .from('help_articles')
      .delete()
      .eq('id', current.id);
    if (error) throw error;
    return { id: current.id };
  },
};

function parse(body: unknown) {
  const result = helpArticleInput.safeParse(body);
  if (!result.success)
    throw errors.badRequest(
      result.error.issues[0]?.message ?? 'ข้อมูลไม่ถูกต้อง',
      result.error.issues,
    );
  return result.data;
}

async function assertSlugFree(slug: string) {
  // ไม่ใช้ unwrap() เพราะ "ไม่พบ" คือกรณีปกติ (slug ว่าง)
  const { data, error } = await db()
    .from('help_articles')
    .select('id')
    .eq('slug', slug)
    .maybeSingle();
  if (error) throw error;
  if (data) throw errors.conflict('slug_taken', 'ชื่อลิงก์ (slug) นี้ถูกใช้แล้ว');
}
