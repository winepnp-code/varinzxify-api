import { z } from 'zod';
import { requireActor, type Actor } from '../../common/guards/actor.guard';
import { errors, unwrap } from '../../common/http/http';
import { routes } from '../../common/router/router';
import { db } from '../../database/supabase.service';
import { controlOnly, createQr, reconcile, requireReady } from './billing';

const plan = z.enum(['starter', 'pro', 'business']);
const positive = z.number().int().min(0).max(10000000);
const pricing = z
  .object({
    code: plan,
    monthly_satang: positive.min(2000),
    theme_satang: positive,
    enabled: z.boolean(),
    storage_mb: positive.min(1),
    staff_limit: positive,
    ai_daily: positive,
  })
  .strict();
const order = z
  .object({
    request: z.uuid(),
    plan,
    slug: z.string().regex(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/),
    branding: z
      .object({
        name: z.string().trim().min(1).max(60),
        theme: z.enum(['classic', 'studio']),
        color: z.string().regex(/^#[a-f0-9]{6}$/i),
        logo: z
          .string()
          .regex(/^data:image\/(?:png|webp|jpeg);base64,[a-zA-Z0-9+/]+=*$/)
          .max(180000)
          .nullable(),
        channels: z
          .array(
            z.enum([
              'shop',
              'games',
              'line-stickers',
              'topup',
              'fonts',
              'cards',
              'mobile',
            ]),
          )
          .min(1)
          .max(7),
      })
      .strict(),
  })
  .strict();

export type RentalPlan = Omit<z.infer<typeof pricing>, 'monthly_satang'> & {
  monthly_satang: number | null;
  features: string[];
};
export type RentalStore = {
  id: string;
  slug: string;
  plan: string;
  status: string;
  support_until: string | null;
  paid_until: string | null;
  auto_renew: boolean;
};
export type RentalBill = {
  id: string;
  store_id: string | null;
  state: string;
  amount_satang: number;
  kind: string;
  due_at: string;
  created_at: string;
};
export type RentalOverview = {
  plans: RentalPlan[];
  stores: RentalStore[];
  bills: RentalBill[];
  history: RentalBill[];
  revenue: number;
  balance: number;
  events: {
    id: number;
    created_at: string;
    action: string;
    store_id: string | null;
    detail: Record<string, unknown>;
  }[];
};
export type RentalResponse = {
  reference?: string;
  qr?: string;
  expires?: string;
  paid?: boolean;
  support?: Record<string, unknown>;
  id?: string;
};

export function assertPlatformOwner(actor: Actor) {
  if (
    actor.aal !== 'aal2' ||
    actor.userId !== process.env.RENTAL_PLATFORM_OWNER_ID
  )
    throw errors.forbidden();
}
async function identity(actor: Actor | null, admin = false) {
  controlOnly();
  const current = requireActor(actor);
  if (admin) assertPlatformOwner(current);
  const { data, error } = await db().auth.admin.getUserById(current.userId);
  if (
    error ||
    !data.user?.email_confirmed_at ||
    !data.user.email ||
    data.user.email !== current.email
  )
    throw errors.forbidden();
  return current.userId;
}
async function overview(
  actor: Actor | null,
  admin: boolean,
): Promise<RentalOverview> {
  const owner = await identity(actor, admin);
  const plans = db().from('rental_plans').select('*').order('monthly_satang');
  const stores = db()
    .from('rental_stores')
    .select('id,slug,status,plan,auto_renew,paid_until,support_until')
    .neq('status', 'cancelled')
    .order('created_at', { ascending: false });
  const [p, s, b, e, account, history, revenue] = await Promise.all([
    admin ? plans : plans.eq('enabled', true),
    admin ? stores : stores.eq('owner_id', owner),
    admin
      ? null
      : db()
          .from('rental_bills')
          .select('id,store_id,state,amount_satang,kind,due_at,created_at')
          .eq('owner_id', owner)
          .in('state', ['open', 'review'])
          .order('created_at', { ascending: false }),
    admin
      ? db()
          .from('rental_events')
          .select('id,action,created_at,store_id,detail')
          .order('id', { ascending: false })
          .limit(100)
      : null,
    admin
      ? null
      : db()
          .from('rental_accounts')
          .select('balance_satang')
          .eq('owner_id', owner)
          .maybeSingle(),
    admin
      ? null
      : db()
          .from('rental_bills')
          .select('id,store_id,state,amount_satang,kind,due_at,created_at')
          .eq('owner_id', owner)
          .eq('state', 'paid')
          .order('paid_at', { ascending: false })
          .limit(20),
    admin ? db().rpc('rental_revenue') : null,
  ]);
  if (account?.error) throw account.error;
  return {
    plans: unwrap(p),
    stores: unwrap(s),
    bills: b ? unwrap(b) : [],
    history: history ? unwrap(history) : [],
    revenue: revenue ? Number(unwrap(revenue)) : 0,
    balance: Number(account?.data?.balance_satang ?? 0),
    events: e ? unwrap(e) : [],
  };
}
async function submit(
  actor: Actor | null,
  body: unknown,
): Promise<RentalResponse> {
  const { action, input } = z
    .object({
      action: z.enum([
        'order',
        'credit',
        'qr',
        'check',
        'plan',
        'auto.on',
        'auto.off',
        'support.allow',
        'support.stop',
        'support.read',
        'retry',
      ]),
      input: z.unknown(),
    })
    .parse(body);
  const owner = await identity(
    actor,
    ['plan', 'retry', 'support.read'].includes(action),
  );
  if (action === 'plan') {
    const values = pricing.parse(input);
    if (values.monthly_satang + values.theme_satang > 10000000)
      throw errors.badRequest();
    const { error } = await db().rpc('rental_price', {
      p_actor: owner,
      p_values: values,
    });
    if (error) throw error;
    return {};
  }
  if (action === 'order' || action === 'credit') {
    await requireReady();
    const shop = action === 'order' ? order.parse(input) : null;
    const credit =
      action === 'credit'
        ? z
            .object({ request: z.uuid(), amount: positive.min(2000) })
            .parse(input)
        : null;
    if (shop) {
      const { data } = await db()
        .from('rental_plans')
        .select('features')
        .eq('code', shop.plan)
        .eq('enabled', true)
        .maybeSingle();
      if (
        !data ||
        shop.branding.channels.some((ch) =>
          ['games', 'cards', 'mobile'].includes(ch)
            ? !data.features.includes('games')
            : ch === 'line-stickers' && !data.features.includes('line'),
        )
      )
        throw errors.badRequest('ช่องทางนี้ไม่รวมอยู่ในแพ็กเกจ');
    }
    const result = await db().rpc('rental_order', {
      p_owner: owner,
      p_request: shop?.request ?? credit?.request,
      p_slug: shop?.slug ?? null,
      p_plan: shop?.plan ?? null,
      p_brand: shop?.branding ?? null,
      p_credit: credit?.amount ?? null,
    });
    if (
      result.error?.code === '23505' ||
      result.error?.message === 'reserved_name'
    )
      throw errors.badRequest('ชื่อเว็บนี้ไม่ว่าง');
    if (result.error?.code === 'P0001')
      throw errors.badRequest('กรุณาตรวจสอบแพ็กเกจและรายการอีกครั้ง');
    return { id: unwrap(result) as string };
  }
  if (action === 'qr') return createQr(owner, z.uuid().parse(input));
  if (action === 'check')
    return reconcile(
      z
        .string()
        .regex(/^7\d{14}$/)
        .parse(input),
      owner,
    );
  const info = unwrap(
    await db().rpc('rental_access', {
      p_actor: owner,
      p_store: z.uuid().parse(input),
      p_action: action,
    }),
    'สิทธิ์เข้าถึงร้าน',
  );
  return action === 'support.read'
    ? { support: info as Record<string, unknown> }
    : {};
}
const r = routes('/rental');
r.get('', async (c) => overview(await c.actor(), false));
r.get('/manage', async (c) => overview(await c.actor(), true));
r.post('', async (c) => submit(await c.actor(), await c.body()), {
  rate: 'write',
});
export const rentalController = r.list;
