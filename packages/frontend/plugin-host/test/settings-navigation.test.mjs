import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const grant = 'settings.open';
const spec = {
  id: 'reading',
  title: 'Reading / خواندن',
  keys: ['first', 'second'],
};
const target = { page: 'section', id: 'reading' };
const invalid = { code: 'invalid' },
  unavailable = { code: 'unavailable' };
const opened = { status: 'opened' };
async function setup(
  t,
  { cloud = false, capabilities = [grant, 'storage'], ...options } = {}
) {
  const page = await collaboration(t, {
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: {
      capabilities,
      contributes: { settings: { $ref: './settings.json' } },
    },
    settingsSchema: {
      type: 'object',
      properties: {
        first: { type: 'string', default: 'initial' },
        second: { type: 'boolean', default: false },
        toString: { type: 'string' },
        hidden: { type: 'string', format: 'secret' },
      },
    },
    ...options,
  });
  const { host, ws, ctx } = page;
  const entry = host.entries.get(plugin);
  const seen = [];
  const config = { before: () => {} };
  host.binding.openSettingsPage = (key, guard) => {
    config.before();
    guard();
    seen.push(key);
  };
  const register = (input = spec) => ctx.settings.registerSection(ws, input);
  const open = (dest = target, opts) => ctx.settings.open(ws, dest, opts);
  const items = () => app.settingsSections(host);
  return { ...page, entry, items, register, open, seen, config };
}

test('allowlisted native screens and declared personal fields are the only settings destinations', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('settings-pages'));
  for (const page of ['appearance', 'about', 'shortcuts', 'extensions'])
    assert.deepEqual(await s.open({ page }), opened);
  assert.deepEqual(s.seen, [
    'appearance',
    'about',
    'shortcuts',
    'plugin:manage',
  ]);
  for (const request of [
    { page: 'billing' },
    { page: 'account' },
    { page: 'workspace:members' },
    { page: 'appearance', path: '/evil' },
    { page: 'section', id: 'other:reading' },
    { page: 'extensions', owner: 'mine' },
  ])
    await assert.rejects(s.open(request), invalid);
  await assert.rejects(s.open(), unavailable);
  const values = structuredClone(spec);
  const sub = s.register(values);
  values.keys.push('hidden');
  assert.deepEqual(s.items()[0].keys, spec.keys);
  assert.deepEqual(await s.open(), opened);
  assert.equal(s.seen.at(-1), 'plugin:section:' + plugin + ':reading');
  assert.equal(s.ctx.settings.get('first'), 'initial');
  assert.throws(() => s.register(), { code: 'conflict' });
  sub.dispose();
  sub.dispose();
  assert.deepEqual(s.items(), []);
  await assert.rejects(s.open(), unavailable);
  assert.equal(s.seen.length, 5);
});

test('reject invalid, unbounded, unsafe and secret sections without mounting even one', async t => {
  const s = await setup(t);
  for (const detail of [
    { keys: ['hidden'] },
    { keys: ['first', 'first'] },
    { keys: ['bad'] },
    { keys: ['constructor'] },
    { keys: ['toString'] },
    { keys: [] },
    { id: 'Unsafe/Path' },
    { title: '\u202edirection' },
    { title: '   ' },
    { description: 'x'.repeat(257) },
    { id: 'other:section' },
    { owner: 'other' },
    { run: () => {} },
    { keys: Array.from({ length: 25 }, () => 'first') },
  ])
    assert.throws(() => s.register({ ...spec, ...detail }), invalid);
  assert.equal(s.items().length, 0);
  for (let i = 0; i < 4; i++) s.register({ ...spec, id: 'page-' + i });
  assert.throws(() => s.register(), { code: 'limit' });
});

test('cancellation, grant revocation and account switches invalidate registration and dispatch', async t => {
  const s = await setup(t, { cloud: true });
  s.register();
  const c = new AbortController();
  c.abort();
  await assert.rejects(s.open(target, { signal: c.signal }), {
    name: 'AbortError',
  });
  s.config.before = () => s.host.grants.set(s.entry, [grant], false);
  await assert.rejects(s.open());
  assert.equal(s.items().length, 0);
  assert.throws(() => s.register(), { code: 'permission_denied' });
  s.host.grants.set(s.entry, [grant], true);
  await assert.rejects(s.open(), unavailable);
  s.register();
  assert.equal(s.items().length, 1);
  s.server.account$.next({ id: 'another' });
  assert.equal(s.items().length, 0);
  assert.deepEqual(s.seen, []);
});

test('workspace changes, disposal, and losing the screen leave no stale controls', async t => {
  const s = await setup(t);
  s.register();
  const [item] = s.items();
  s.config.before = () => {
    s.host.binding.openSettingsPage = undefined;
  };
  await assert.rejects(s.open(), unavailable);
  s.host.binding.set();
  assert.equal(item.valid(), false);
  assert.deepEqual(s.items(), []);
  assert.deepEqual(s.seen, []);
  const second = await setup(t);
  second.register();
  second.entry.lifetime.dispose();
  assert.equal(second.items().length, 0);
});

test('no permission, app install changes or a disabled extension cannot reach settings', async t => {
  const denied = await setup(t, { capabilities: ['storage'] });
  assert.throws(() => denied.register(), { code: 'missing_capability' });
  await assert.rejects(denied.open({ page: 'about' }), {
    code: 'missing_capability',
  });
  const s = await setup(t);
  s.register();
  // Replacing a running installation is also checked against persistent state.
  s.host.storage.setItem('installation:' + plugin, 'new');
  assert.equal(s.items().length, 0);
  await assert.rejects(s.open(), { code: 'disposed' });
  assert.deepEqual(s.seen, []);
});

test('a replaced section cannot redirect the pending open even with the same id', async t => {
  const s = await setup(t);
  const old = s.register();
  s.config.before = () => {
    old.dispose();
    s.register({ ...spec, keys: ['second'] });
  };
  await assert.rejects(s.open(), unavailable);
  assert.deepEqual(s.seen, []);
  assert.deepEqual(s.items()[0].keys, ['second']);
});

test('a deployment supports named settings and rejects attempts to open the extension manager', async t => {
  const s = await setup(t);
  const previous = globalThis.testBuild;
  globalThis.testBuild = { ...previous, deploymentPlugins: true };
  t.after(() => {
    globalThis.testBuild = previous;
  });
  await assert.rejects(s.open({ page: 'extensions' }), unavailable);
  const registration = s.register();
  assert.deepEqual(await s.open(), opened);
  assert.deepEqual(await s.open({ page: 'appearance' }), opened);
  assert.deepEqual(s.seen, [
    'plugin:section:' + plugin + ':reading',
    'appearance',
  ]);
  registration.dispose();
  await assert.rejects(s.open(), unavailable);
  assert.equal(s.seen.length, 2);
});
