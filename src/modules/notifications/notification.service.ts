import {
  type Actor,
  requireActor,
  requirePermission,
} from '../../common/guards/actor.guard';
import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';

const canSeeSystemAlerts = (actor: Actor) =>
  !actor.mfaRequired &&
  actor.roles.some((role) => role === 'super_admin' || role === 'admin');

export const notificationService = {
  async listMine(actor: Actor | null, limit = 30) {
    const a = requireActor(actor);
    const query = db()
      .from('notifications')
      .select('id, type, title, body, link, read_at, created_at')
      .eq('user_id', a.userId)
      .order('created_at', { ascending: false })
      .limit(Math.min(limit, 100));
    return unwrap(
      await (canSeeSystemAlerts(a)
        ? query
        : query.neq('type', 'system_monitor')),
    ) as {
      id: string;
      type: string;
      title: string;
      body: string | null;
      link: string | null;
      read_at: string | null;
      created_at: string;
    }[];
  },

  async unreadCount(actor: Actor | null) {
    const a = requireActor(actor);
    const query = db()
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', a.userId)
      .is('read_at', null);
    const { count } = await (canSeeSystemAlerts(a)
      ? query
      : query.neq('type', 'system_monitor'));
    return count ?? 0;
  },

  async markAllRead(actor: Actor | null) {
    const a = requireActor(actor);
    const query = db()
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', a.userId)
      .is('read_at', null);
    await (canSeeSystemAlerts(a) ? query : query.neq('type', 'system_monitor'));
  },

  async broadcast(
    actor: Actor | null,
    userIds: string[],
    title: string,
    body?: string,
    link?: string,
  ) {
    requirePermission(actor, 'notifications.manage');
    const rows = userIds.slice(0, 1000).map((user_id) => ({
      user_id,
      type: 'broadcast',
      title,
      body: body ?? null,
      link: link ?? null,
    }));
    if (rows.length)
      unwrap(await db().from('notifications').insert(rows).select('id'));
    return { sent: rows.length };
  },
};
