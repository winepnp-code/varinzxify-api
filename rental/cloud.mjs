import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import { tenantIdentity, policyFor, shopSettings } from './provision.mjs';

export function requireConfig(env) {
  const names = [
    'RENTAL_DB_URL',
    'RENTAL_DB_SERVICE_KEY',
    'RENTAL_CONTROL_API',
    'RENTAL_CRON_SECRET',
    'RENTAL_MASTER_KEY',
    'RENTAL_VERCEL_TOKEN',
    'RENTAL_VERCEL_TEAM',
    'RENTAL_API_REPO_ID',
    'RENTAL_WEB_REPO_ID',
    'RENTAL_SUPABASE_TOKEN',
    'RENTAL_ORG_ID',
    'RENTAL_REGION',
    'RENTAL_DNS_URL',
    'RENTAL_DNS_TOKEN',
    'RENTAL_MAIL_URL',
    'RENTAL_MAIL_TOKEN',
  ];
  for (const name of names) {
    if (!env[name]) throw new Error('missing ' + name);
    if (
      (name.endsWith('_URL') || name === 'RENTAL_CONTROL_API') &&
      new URL(env[name]).protocol !== 'https:'
    )
      throw new Error('https required');
  }
  if (
    Buffer.from(env.RENTAL_MASTER_KEY, 'base64').length !== 32 ||
    env.RENTAL_PROVISION !== 'enabled'
  )
    throw new Error('worker disabled');
}
export async function request(
  url,
  token,
  method = 'GET',
  body,
  optional = false,
) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(45000),
  });
  if (optional && res.status === 404) return null;
  if (!res.ok) throw new Error('provider ' + res.status);
  const raw = await res.text();
  return raw ? JSON.parse(raw) : true;
}
export function checked({ data, error }) {
  if (error) throw new Error('database request failed');
  return data;
}

export function cloud(store, plan, email, env) {
  const t = tenantIdentity(store, Buffer.from(env.RENTAL_MASTER_KEY, 'base64'));
  const sb = (path, method, body) =>
    request(
      'https://api.supabase.com/v1/projects' + path,
      env.RENTAL_SUPABASE_TOKEN,
      method,
      body,
    );
  const vc = (path, method, body, optional) =>
    request(
      'https://api.vercel.com' +
        path +
        (path.includes('?') ? '&' : '?') +
        'teamId=' +
        encodeURIComponent(env.RENTAL_VERCEL_TEAM),
      env.RENTAL_VERCEL_TOKEN,
      method,
      body,
      optional,
    );
  const dns = (action, entries) =>
    request(env.RENTAL_DNS_URL, env.RENTAL_DNS_TOKEN, 'POST', {
      action,
      store: store.id,
      entries,
      overwrite: false,
    });
  let keys;
  async function auth(ref) {
    if (!keys) {
      const entries = await sb('/' + ref + '/api-keys?reveal=true');
      const secret = entries.find((k) => k.name === 'service_role')?.api_key;
      const anon = entries.find((k) => k.name === 'anon')?.api_key;
      if (!secret || !anon) throw new Error('missing project keys');
      const url = 'https://' + ref + '.supabase.co';
      keys = {
        url,
        secret,
        anon,
        db: createClient(url, secret, {
          auth: { persistSession: false, autoRefreshToken: false },
        }),
      };
    }
    return keys;
  }
  async function deploy(kind, ref) {
    const api = kind === 'api',
      name = t.name + '-' + kind;
    const repo = 'winepnp-code/varinzxify-' + kind;
    const repoId = api ? env.RENTAL_API_REPO_ID : env.RENTAL_WEB_REPO_ID;
    const { url, secret, anon } = await auth(ref);
    let project = await vc('/v9/projects/' + name, 'GET', undefined, true);
    if (!project)
      project = await vc('/v11/projects', 'POST', {
        name,
        framework: 'nextjs',
        gitRepository: { type: 'github', repo },
      });
    if (
      project.name !== name ||
      String(project.link?.repoId) !== String(repoId)
    )
      throw new Error('project mismatch');
    const vars = { INTERNAL_API_KEY: t.internal, API_URL: 'https://' + t.api };
    if (api) {
      // รับคีย์ส่งอีเมลเฉพาะร้าน ไม่มีการใช้คีย์ส่วนกลางในร้านลูกค้า
      const mail = await request(
        env.RENTAL_MAIL_URL,
        env.RENTAL_MAIL_TOKEN,
        'POST',
        { store: store.id, domain: t.site },
      );
      if (mail.store !== store.id || !mail.key?.startsWith('re_') || !mail.from)
        throw new Error('mail unavailable');
      Object.assign(vars, {
        SUPABASE_URL: url,
        SUPABASE_SERVICE_ROLE_KEY: secret,
        SITE_URL: 'https://' + t.site,
        INVENTORY_ENCRYPTION_KEY: t.inventory,
        CRON_SECRET: t.cron,
        RENTAL_TENANT: store.id,
        SITE_STORAGE_LIMIT_MB: String(plan.storage_mb),
        RESEND_API_KEY: mail.key,
        EMAIL_FROM: mail.from,
      });
    } else
      Object.assign(vars, {
        RENTAL_TENANT: store.id,
        NEXT_PUBLIC_SUPABASE_URL: url,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: anon,
        NEXT_PUBLIC_SITE_URL: 'https://' + t.site,
      });
    await vc(
      '/v10/projects/' + project.id + '/env?upsert=true',
      'POST',
      Object.entries(vars).map(([key, value]) => ({
        key,
        value,
        type: 'encrypted',
        target: ['production'],
      })),
    );
    const previous = await vc(
      '/v6/deployments?projectId=' + project.id + '&limit=10&target=production',
    );
    let build = previous.deployments.find(
      (d) =>
        d.meta?.rentalId === store.id &&
        !['ERROR', 'CANCELED'].includes(d.state),
    );
    if (!build)
      build = await vc('/v13/deployments', 'POST', {
        name,
        project: project.id,
        target: 'production',
        gitSource: { type: 'github', repoId: String(repoId), ref: 'main' },
        meta: { rentalId: store.id },
      });
    return { id: project.id, build: build.uid ?? build.id };
  }
  return {
    async reserve() {
      const result = await dns('reserve', [{ host: t.site }, { host: t.api }]);
      if (result.store !== store.id || result.reserved !== true)
        throw new Error('dns unavailable');
      return true;
    },
    async database() {
      const projects = (await sb('')).filter(
        (p) => p.name === t.name && p.organization_id === env.RENTAL_ORG_ID,
      );
      if (projects.length > 1) throw new Error('ambiguous project');
      const project =
        projects[0] ??
        (await sb('', 'POST', {
          organization_id: env.RENTAL_ORG_ID,
          name: t.name,
          region: env.RENTAL_REGION,
          db_pass: t.password,
        }));
      if (
        !/^[a-z0-9]{20}$/.test(project.id) ||
        env.RENTAL_DB_URL.includes(project.id)
      )
        throw new Error('invalid project');
      return project.id;
    },
    async install(ref) {
      const p = await sb('/' + ref);
      if (
        p.name !== t.name ||
        p.organization_id !== env.RENTAL_ORG_ID ||
        p.status !== 'ACTIVE_HEALTHY'
      )
        throw new Error('not ready');
      const sql = (query) =>
        sb('/' + ref + '/database/query', 'POST', { query });
      const dir = new URL('../supabase/migrations/', import.meta.url);
      const files = (await readdir(dir))
        .filter((x) => /^\d{14}_[a-zA-Z0-9_-]+\.sql$/.test(x))
        .sort();
      if (!files.some((f) => f.includes('owner_invitations')))
        throw new Error('missing migrations');
      await sql(
        'create schema if not exists supabase_migrations; create table if not exists supabase_migrations.schema_migrations(version text primary key,name text,statements text[])',
      );
      const applied = new Set(
        (
          await sql('select version from supabase_migrations.schema_migrations')
        ).map((x) => x.version),
      );
      for (const file of files) {
        const version = file.slice(0, 14);
        if (applied.has(version)) continue;
        const body = await readFile(new URL(file, dir), 'utf8');
        await sql(
          body +
            "\n;insert into supabase_migrations.schema_migrations(version,name) values ('" +
            version +
            "','" +
            file.slice(15, -4) +
            "');",
        );
      }
      await sql(
        (await readFile(new URL('./tenant.sql', import.meta.url), 'utf8')) +
          "\nnotify pgrst,'reload schema';",
      );
      await sb('/' + ref + '/config/auth', 'PATCH', {
        site_url: 'https://' + t.site,
        uri_allow_list: 'https://' + t.site + '/auth/**',
        mailer_autoconfirm: false,
        mfa_totp_enroll_enabled: true,
        mfa_totp_verify_enabled: true,
      });
      return files.at(-1).slice(0, 14);
    },
    async configure(ref) {
      const { db } = await auth(ref);
      let path = null;
      if (store.branding.logo) {
        const [header, encoded] = store.branding.logo.split(',');
        const contentType = header.slice(5, -7);
        path = 'branding/' + store.id + '.' + contentType.split('/')[1];
        checked(
          await db.storage
            .from('product-images')
            .upload(path, Buffer.from(encoded, 'base64'), {
              contentType,
              upsert: true,
            }),
        );
      }
      checked(
        await db
          .from('store_settings')
          .upsert(shopSettings(store.branding, path)),
      );
      return true;
    },
    deploy,
    async domains(backend, frontend) {
      const entries = [];
      for (const [host, project] of [
        [t.api, backend],
        [t.site, frontend],
      ]) {
        const deployment = await vc('/v13/deployments/' + project.build);
        if (deployment.readyState !== 'READY') {
          if (['ERROR', 'CANCELED'].includes(deployment.readyState))
            throw new Error('build failed');
          throw new Error('build pending');
        }
        const old = await vc(
          '/v9/projects/' + project.id + '/domains/' + host,
          'GET',
          undefined,
          true,
        );
        if (!old)
          await vc('/v10/projects/' + project.id + '/domains', 'POST', {
            name: host,
          });
        entries.push({ host, project: project.id });
      }
      const r = await dns('publish', entries);
      if (r.store !== store.id || !r.published) throw new Error('dns pending');
      return true;
    },
    async sync(ref) {
      const { db } = await auth(ref);
      checked(
        await db
          .from('rental_policy')
          .upsert(policyFor(store, plan), { onConflict: 'store_id' }),
      );
    },
    async health() {
      const data = await request('https://' + t.api + '/api/v1/health/ready');
      if (!data.data) throw new Error('unhealthy');
      const site = await fetch('https://' + t.site + '/', {
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
      if (!site.ok || !site.headers.get('content-type')?.includes('text/html'))
        throw new Error('unhealthy');
      await site.body?.cancel();
    },
    async invite(ref) {
      const { db } = await auth(ref);
      const previous = checked(
        await db
          .from('owner_invitations')
          .select('state,id')
          .eq('email', email)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      );
      if (['sent', 'accepted'].includes(previous?.state)) return true;
      if (previous?.state === 'sending') throw new Error('delivery pending');
      const ticket = randomBytes(32).toString('hex');
      const dispatch_hash = createHash('sha256').update(ticket).digest('hex');
      if (previous?.state === 'queued')
        checked(
          await db
            .from('owner_invitations')
            .update({ dispatch_hash })
            .eq('id', previous.id)
            .eq('state', 'queued')
            .select('id')
            .single(),
        );
      else
        checked(
          await db.from('owner_invitations').insert({ email, dispatch_hash }),
        );
      const response = await request(
        'https://' + t.api + '/api/v1/auth/owner-invite',
        null,
        'POST',
        { ticket },
      );
      if (!response.data?.sent) throw new Error('mail failed');
      return true;
    },
  };
}
