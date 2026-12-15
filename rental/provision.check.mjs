import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  tenantIdentity,
  runStore,
  policyFor,
  shopSettings,
} from './provision.mjs';
import { requireConfig } from './cloud.mjs';

test('ทดสอบเปิดร้าน A และ B กู้จากปัญหา DNS โดยไม่สร้างโครงการหรือส่งคำเชิญซ้ำ', async () => {
  const master = randomBytes(32);
  const projects = new Set();
  const invitations = [];
  const identities = [];
  for (const slug of ['pilot-a', 'pilot-b']) {
    const store = {
      id: randomUUID(),
      slug,
      checkpoint: {},
      paid_until: '2027-03-01T00:00:00.000Z',
    };
    const identity = tenantIdentity(store, master);
    identities.push(identity);
    let healthy = false;
    const create = async (id) => {
      assert(!projects.has(id));
      projects.add(id);
      return id;
    };
    const adapter = {
      reserve: async () => true,
      database: () => create(identity.name),
      install: async () => true,
      configure: async () => true,
      deploy: (kind) => create(identity.name + '-' + kind),
      domains: async () => true,
      sync: async () => true,
      health: async () => {
        if (!healthy) throw new Error('dns');
      },
      invite: async () => {
        invitations.push(store.id);
        return true;
      },
    };
    const save = async (checkpoint) => {
      store.checkpoint = checkpoint;
    };
    await assert.rejects(runStore(store, adapter, save), /dns/);
    assert(!invitations.includes(store.id));
    healthy = true;
    await runStore(store, adapter, save);
    await runStore(store, adapter, save);
    assert.equal(store.checkpoint.stage, 'ready');
    assert(!JSON.stringify(store.checkpoint).includes(identity.inventory));
    assert.equal(
      policyFor(store, {
        features: [],
        ai_daily: 0,
        storage_mb: 50,
        staff_limit: 1,
      }).valid_until,
      '2027-03-04T00:00:00.000Z',
    );
  }
  assert.equal(projects.size, 6);
  assert.equal(invitations.length, 2);
  for (const key of Object.keys(identities[0]))
    assert.notEqual(identities[0][key], identities[1][key]);
});
test('ปิดการสร้างโครงการเมื่อไม่มีการตั้งค่าและแยกช่องทางตามที่เลือก', () => {
  assert.throws(() => requireConfig({}));
  const settings = shopSettings(
    {
      theme: 'studio',
      name: 'Test',
      channels: ['shop', 'fonts'],
      color: '#772299',
    },
    null,
  );
  assert.equal(settings[1].value.mode, 'dark');
  assert.equal(settings[2].value.games, false);
  assert.equal(settings[2].value.fonts, true);
});
