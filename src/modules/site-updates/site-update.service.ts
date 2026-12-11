import { z } from 'zod';

import { requireActor, type Actor } from '../../common/guards/actor.guard';
import { errors } from '../../common/http/http';
import { db } from '../../database/supabase.service';

const updateIdSchema = z.uuid();

type SiteUpdateRow = {
  id: string;
  kind: 'restock' | 'important' | 'update';
  audience: 'all' | 'members';
  title: string;
  body: string;
  link: string | null;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
};

export const siteUpdateService = {
  async list(actor: Actor | null, limit = 30) {
    const now = new Date().toISOString();
    let query = db()
      .from('site_updates')
      .select(
        'id, kind, audience, title, body, link, starts_at, ends_at, created_at',
      )
      .eq('active', true)
      .or(`starts_at.is.null,starts_at.lte.${now}`)
      .or(`ends_at.is.null,ends_at.gt.${now}`)
      .order('created_at', { ascending: false });
    if (!actor) query = query.eq('audience', 'all');
    const { data, error } = await query.limit(limit);
    if (error) throw error;

    const rows = ((data ?? []) as SiteUpdateRow[]).filter(
      (row) => row.audience === 'all' || actor !== null,
    );
    const readAt = new Map<string, string>();
    if (actor && rows.length) {
      const { data: readRows, error: readError } = await db()
        .from('site_update_reads')
        .select('update_id, read_at')
        .eq('user_id', actor.userId)
        .in(
          'update_id',
          rows.map((row) => row.id),
        );
      if (readError) throw readError;
      for (const row of (readRows ?? []) as {
        update_id: string;
        read_at: string;
      }[]) {
        readAt.set(row.update_id, row.read_at);
      }
    }

    const items = rows.map(({ audience: _audience, ...row }) => ({
      ...row,
      read_at: readAt.get(row.id) ?? null,
    }));
    return {
      items,
      unread_count: items.filter((item) => item.read_at === null).length,
    };
  },

  async markRead(actor: Actor | null, rawId: string) {
    const user = requireActor(actor);
    const id = updateIdSchema.parse(rawId);
    const now = new Date().toISOString();
    const { data, error } = await db()
      .from('site_updates')
      .select('id')
      .eq('id', id)
      .eq('active', true)
      .or(`starts_at.is.null,starts_at.lte.${now}`)
      .or(`ends_at.is.null,ends_at.gt.${now}`)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw errors.notFound('การแจ้งเตือน');

    const readAt = new Date().toISOString();
    const { error: saveError } = await db()
      .from('site_update_reads')
      .upsert(
        { user_id: user.userId, update_id: id, read_at: readAt },
        { onConflict: 'user_id,update_id' },
      );
    if (saveError) throw saveError;
    return { id, read_at: readAt };
  },

  async markAllRead(actor: Actor | null) {
    const user = requireActor(actor);
    const { items } = await this.list(user, 50);
    const unread = items.filter((item) => item.read_at === null);
    if (!unread.length) return { marked: 0 };

    const readAt = new Date().toISOString();
    const { error } = await db()
      .from('site_update_reads')
      .upsert(
        unread.map((item) => ({
          user_id: user.userId,
          update_id: item.id,
          read_at: readAt,
        })),
        { onConflict: 'user_id,update_id' },
      );
    if (error) throw error;
    return { marked: unread.length };
  },
};

export async function scanRestockedVariants() {
  const { data, error } = await db().rpc('publish_restock_site_updates');
  if (error) throw error;
  return { created: Number(data ?? 0) };
}
