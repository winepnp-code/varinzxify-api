import { type Actor, requireActor } from '../../common/guards/actor.guard';
import { unwrap } from '../../common/http/http';
import { db } from '../../database/supabase.service';
import { settingsService } from '../settings/settings.service';

import { redeemInput } from './dtos/reward.dto';
import { cardProgress } from './reward.logic';
import type { StarCard, StarHistoryItem } from './types/reward.type';

export const rewardService = {
  async card(actor: Actor | null): Promise<StarCard> {
    const a = requireActor(actor);
    const [profile, settings, content, expiring] = await Promise.all([
      db()
        .from('profiles')
        .select('customer_code, stars')
        .eq('id', a.userId)
        .single(),
      settingsService.getPublic(),
      settingsService.getContent(),
      db()
        .from('star_transactions')
        .select('delta, expires_at')
        .eq('user_id', a.userId)
        .gt('delta', 0)
        .gt('expires_at', new Date().toISOString())
        .order('expires_at')
        .limit(1),
    ]);
    const p = unwrap(profile) as { customer_code: string; stars: number };
    const cheapest = content.rewards[0]?.stars_cost ?? null;
    const progress = cardProgress(
      p.stars,
      settings.star_rules?.card_slots ?? 10,
      cheapest,
    );
    const next = (expiring.data?.[0] ?? null) as {
      delta: number;
      expires_at: string;
    } | null;
    return {
      customer_code: p.customer_code,
      stars: p.stars,
      slots: settings.star_rules?.card_slots ?? 10,
      ...progress,
      next_expiry: next ? { stars: next.delta, at: next.expires_at } : null,
    };
  },

  async history(actor: Actor | null, limit = 30): Promise<StarHistoryItem[]> {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('star_transactions')
        .select('id, delta, reason, expires_at, created_at')
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false })
        .limit(Math.min(limit, 100)),
    ) as StarHistoryItem[];
  },

  async redeem(actor: Actor | null, input: unknown) {
    const a = requireActor(actor);
    const { reward_id, request_key } = redeemInput.parse(input);
    const id = unwrap(
      await db().rpc('redeem_reward', {
        p_user: a.userId,
        p_reward: reward_id,
        p_request_key: request_key,
      }),
    ) as string;
    return { redemption_id: id };
  },

  async redemptions(actor: Actor | null) {
    const a = requireActor(actor);
    return unwrap(
      await db()
        .from('redemptions')
        .select('id, stars_spent, status, created_at, reward:rewards(name)')
        .eq('user_id', a.userId)
        .order('created_at', { ascending: false })
        .limit(50),
    );
  },
};
