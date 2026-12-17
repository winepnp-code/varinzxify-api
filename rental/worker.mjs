// เรียกทุกนาทีจากเครื่องงานเบื้องหลัง แยกสิทธิ์จากเว็บและ API ที่รับคำขอสาธารณะ
import { createClient } from '@supabase/supabase-js';
import { checked, cloud, request, requireConfig } from './cloud.mjs';
import { runStore } from './provision.mjs';

async function work(db, store, env) {
  let state = store.checkpoint;
  const update = async (values) => {
    checked(
      await db
        .from('rental_stores')
        .update(values)
        .eq('id', store.id)
        .eq('lease_until', store.lease_until)
        .select('id')
        .single(),
    );
  };
  try {
    const plan = checked(
      await db.from('rental_plans').select('*').eq('code', store.plan).single(),
    );
    const { user } = checked(await db.auth.admin.getUserById(store.owner_id));
    if (!user?.email_confirmed_at || !user.email)
      throw new Error('owner unavailable');
    const adapter = cloud(store, plan, user.email.toLowerCase(), env);
    await runStore(store, adapter, async (checkpoint) => {
      state = checkpoint;
      await update({ checkpoint });
    });
    if (
      !checked(
        await db.rpc('rental_ready', {
          p_store: store.id,
          p_lease: store.lease_until,
        }),
      )
    )
      return;
    // อ่านวันหมดอายุที่ฐานคำนวณจริง รวมถึงกรณีเพิ่งรับชำระระหว่างตรวจสุขภาพ
    const latest = checked(
      await db
        .from('rental_stores')
        .select('paid_until')
        .eq('id', store.id)
        .single(),
    );
    if (latest.paid_until !== store.paid_until) {
      store.paid_until = latest.paid_until;
      try {
        await adapter.sync(state.ref);
      } catch {
        await db
          .from('rental_stores')
          .update({ last_sync: null, last_error: 'sync' })
          .eq('id', store.id);
      }
    }
  } catch (error) {
    const stage = state.stage ?? 'prepare';
    const retry = { ...state, attempts: (state.attempts ?? 0) + 1 };
    if (error.message === 'build failed') {
      delete retry.backend;
      delete retry.frontend;
    }
    if (stage === 'health') retry.health = 'failed';
    const failed = store.status === 'provisioning' && retry.attempts >= 12;
    await update({
      checkpoint: retry,
      last_error: stage,
      lease_until: new Date(Date.now() + 60000).toISOString(),
      ...(failed ? { status: 'failed', lease_until: null } : {}),
    });
    if (failed || retry.attempts === 1)
      checked(
        await db.from('rental_events').insert({
          action: failed ? 'provision.failed' : 'check.failed',
          store_id: store.id,
        }),
      );
    console.warn('ร้านต้องตรวจซ้ำ', store.id, stage);
  }
}

async function tick(env) {
  requireConfig(env);
  const db = createClient(env.RENTAL_DB_URL, env.RENTAL_DB_SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const cycle = await request(
    new URL('/api/cron/rental-cycle', env.RENTAL_CONTROL_API),
    env.RENTAL_CRON_SECRET,
  );
  if (!cycle.data || cycle.data.errors)
    console.warn('ตรวจผลชำระและการส่งอีเมลอีกครั้ง');
  checked(
    await db
      .from('rental_worker')
      .upsert({ id: true, seen_at: new Date().toISOString() }),
  );
  for (let i = 0; i < 10; i++) {
    const [store] = checked(await db.rpc('rental_claim'));
    if (!store) return;
    await work(db, store, env);
  }
}
tick(process.env).catch(() => {
  console.error('งานศูนย์เช่าล้มเหลว ตรวจการตั้งค่าและสถานะบริการ');
  process.exitCode = 1;
});
