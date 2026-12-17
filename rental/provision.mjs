import { hkdfSync } from 'node:crypto';

// ผู้เช่าแก้ชื่อโครงการและชื่อโดเมนปลายทางเองไม่ได้
export function tenantIdentity(store, master) {
  if (
    !/^[a-f0-9-]{36}$/.test(store.id) ||
    !/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(store.slug) ||
    master.length !== 32
  )
    throw new Error('invalid tenant');
  const key = (purpose) =>
    Buffer.from(hkdfSync('sha256', master, store.id, 'vizmi/' + purpose, 32));
  const name = 'vz-' + store.id.replaceAll('-', '');
  return {
    name,
    site: store.slug + '.vizmi.xyz',
    api: 'api-' + store.slug + '.vizmi.xyz',
    inventory: key('inventory').toString('base64'),
    internal: key('internal').toString('hex'),
    cron: key('cron').toString('hex'),
    password: key('database').toString('base64url') + '!Aa9',
  };
}

export async function runStore(store, adapter, save) {
  const state = { ...store.checkpoint };
  const record = async (changes) => {
    Object.assign(state, changes);
    await save({ ...state });
  };
  async function stage(key, fn) {
    if (state[key]) return;
    await record({ stage: key });
    const result = await fn();
    if (!result) throw new Error('missing result');
    await record({ [key]: result });
  }
  await stage('reserved', () => adapter.reserve());
  await stage('ref', () => adapter.database());
  await stage('installed', () => adapter.install(state.ref));
  await stage('configured', () => adapter.configure(state.ref));
  await stage('backend', () => adapter.deploy('api', state.ref));
  await stage('frontend', () => adapter.deploy('web', state.ref));
  await stage('domains', () => adapter.domains(state.backend, state.frontend));
  await record({ stage: 'sync' });
  await adapter.sync(state.ref);
  await record({ stage: 'health', health: 'checking' });
  await adapter.health();
  await record({ health: 'ok' });
  await stage('invited', () => adapter.invite(state.ref));
  await record({ stage: 'ready', attempts: 0 });
}

export function shopSettings(brand, path) {
  const dark = brand.theme === 'studio';
  const channels = Object.fromEntries(
    ['shop', 'fonts', 'topup', 'games', 'line-stickers', 'cards', 'mobile'].map(
      (c) => [c, brand.channels.includes(c)],
    ),
  );
  return [
    {
      key: 'store',
      value: {
        name: brand.name,
        tagline: '',
        logo_path: path,
        favicon_path: null,
      },
    },
    {
      key: 'theme',
      value: {
        preset: 'custom',
        primary: brand.color,
        background: dark ? '#17151d' : '#ffffff',
        mode: dark ? 'dark' : 'light',
        radius: dark ? 0.8 : 1.25,
      },
    },
    { key: 'channels', value: { home: brand.channels[0], ...channels } },
  ];
}
export function policyFor(store, plan) {
  return {
    singleton: true,
    store_id: store.id,
    valid_until: store.paid_until
      ? new Date(Date.parse(store.paid_until) + 3 * 86400000).toISOString()
      : null,
    features: plan.features,
    staff_limit: plan.staff_limit,
    storage_mb: plan.storage_mb,
    ai_daily: plan.ai_daily,
  };
}
