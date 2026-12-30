import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { setupWorkbench as setup } from './workbench-navigation-fixture.mjs';

const stale = { code: 'stale' },
  denied = { code: 'permission_denied' };
const section = { menu: 'sidebar', section: 'organize' };
const tag = { menu: 'tag', id: 'missing' };
const spec = (menu, run = () => {}) => ({
  menu,
  id: 'open',
  title: 'مرور پوشه‌ها',
  run,
});
const add = (s, value) => s.ctx.ui.registerMenuAction(s.ws, value);
const items = (s, at = section) => app.contextMenuItems(s.host, at);
const pick = (s, at) => items(s, at)[0].run;
const quota = s =>
  s
    .topic('workspace.access.changed')
    .next({ changed: true, reason: 'quota-state-changed' });

test('native navigation passes only the chosen workspace ID and target, with one dispatch per menu opening', async t => {
  const s = await setup(t);
  const { ctx, ws } = s;
  assert(ctx.env.supports('context-menus'));
  const targets = [
    section,
    { menu: 'sidebar', section: 'favorites' },
    { menu: 'sidebar', section: 'tags' },
    { menu: 'sidebar', section: 'collections' },
    { menu: 'folder', id: await ctx.folders.create(ws, { name: 'پروژه' }) },
    { menu: 'tag', id: await ctx.tags.create(ws, { name: 'فوری' }) },
    {
      menu: 'collection',
      id: await ctx.collections.create(ws, { name: 'مجموعه' }),
    },
  ];
  const calls = [];
  const registrations = [...new Set(targets.map(at => at.menu))].map(menu =>
    add(
      s,
      spec(menu, (at, signal) => {
        signal.throwIfAborted();
        calls.push(at);
      })
    )
  );
  assert.deepEqual(calls, []);
  for (const at of targets) {
    const [item] = items(s, at);
    assert.equal(item.id, plugin + ':' + at.menu + ':open');
    assert.equal(item.title, plugin + ' · مرور پوشه‌ها');
    await item.run();
    await assert.rejects(item.run(), stale);
  }
  await pick(s)();
  assert.deepEqual(
    calls,
    [...targets, section].map(at => ({ workspaceId: ws.id, ...at }))
  );
  assert.deepEqual(items(s, { menu: 'sidebar', section: 'private' }), []);
  assert.deepEqual(items(s, { menu: 'folder', id: 'some/path' }), []);
  for (const sub of registrations) sub.dispose();
  for (const at of targets) assert.equal(items(s, at).length, 0);
});
test('registration validates menu, IDs, title and handler, bounds duplicates and refuses desktop menus on web', async t => {
  const s = await setup(t);
  const valid = spec('sidebar');
  for (const patch of [
    { menu: 'document' },
    { id: '' },
    { id: 'a/b' },
    { id: 'x'.repeat(65) },
    { title: ' ' },
    { title: 'T\nX' },
    { title: 'bad\u202eX' },
    { title: 'x'.repeat(91) },
    { run: 42 },
    { path: '/private' },
  ])
    assert.throws(() => add(s, { ...valid, ...patch }), { code: 'invalid' });
  assert.throws(() => add(s, spec('tab')), { code: 'unavailable' });
  const sub = add(s, valid);
  assert.throws(() => add(s, valid), { code: 'conflict' });
  for (let i = 1; i < 16; i++) add(s, { ...valid, id: 'a' + i });
  assert.throws(() => add(s, { ...valid, id: 'other' }), { code: 'limit' });
  sub.dispose();
  add(s, valid);
  s.entry.lifetime.dispose();
  assert.deepEqual(items(s), []);
});
test('an open menu never retargets a deleted folder, withdrawn action or new registration', async t => {
  const s = await setup(t);
  const { ctx, ws } = s;
  let calls = 0;
  const action = spec('folder', () => calls++);
  const old = add(s, action);
  const id = await ctx.folders.create(ws, { name: 'قبل' });
  const held = pick(s, { menu: 'folder', id });
  await ctx.folders.remove(ws, id);
  await assert.rejects(held(), stale);
  const another = await ctx.folders.create(ws, { name: 'قبل' });
  const again = pick(s, { menu: 'folder', id: another });
  old.dispose();
  add(s, action);
  await assert.rejects(again());
  assert.equal(calls, 0);
});
test('sidebar and metadata grants are independent and an old selection cannot survive revocation', async t => {
  const s = await setup(t);
  let count = 0;
  add(
    s,
    spec('sidebar', () => count++)
  );
  add(s, spec('tag'));
  const chosen = pick(s);
  s.grant('workbench.read', false);
  assert.throws(() => add(s, spec('sidebar')), denied);
  s.grant('workbench.read', true);
  assert.equal(items(s).length, 0);
  assert.equal(items(s, tag).length, 1);
  await assert.rejects(chosen());
  add(
    s,
    spec('sidebar', () => count++)
  );
  s.grant('notes.read', false);
  assert.equal(items(s, tag).length, 0);
  await pick(s)();
  assert.equal(count, 1);
});
test('cloud checks actual workspace rights, including a viewer without write access and account replacement', async t => {
  const s = await setup(t, true);
  const id = await s.ctx.tags.create(s.ws, { name: 'مهم' });
  const at = { menu: 'tag', id };
  let calls = 0;
  add(
    s,
    spec('tag', () => calls++)
  );
  s.grant('workspace.write', false);
  s.server.access.role = 'External';
  s.server.access.permissions.Workspace_Properties_Update = false;
  await pick(s, at)();
  s.server.access.permissions.Workspace_Properties_Read = false;
  await assert.rejects(pick(s, at)(), denied);
  s.server.access.permissions.Workspace_Properties_Read = true;
  const held = pick(s, at);
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  await assert.rejects(held());
  assert.equal(items(s, at).length, 0);
  assert.equal(calls, 1);
});
test('running commands survive quota notices only while access remains, reject double starts and clean up streams', async t => {
  const s = await setup(t, true);
  let running;
  const started = Promise.withResolvers();
  add(
    s,
    spec('sidebar', (_, signal) => {
      running = signal;
      started.resolve();
      return new Promise(() => {});
    })
  );
  const first = pick(s)();
  await started.promise;
  await assert.rejects(pick(s)(), { code: 'busy' });
  quota(s);
  await setImmediate();
  assert.equal(running.aborted, false);
  s.server.access.permissions.Workspace_Read = false;
  quota(s);
  await assert.rejects(first, denied);
  assert(running.aborted);
  assert.equal(s.topic('workspace.access.changed').observers.length, 0);
});
test('cloud membership loss while the workspace answer is in flight prevents dispatch', async t => {
  const s = await setup(t, true);
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  let called = false;
  add(
    s,
    spec('sidebar', () => {
      called = true;
    })
  );
  s.server.before = async name => {
    if (name === 'workspace.access.get') {
      started.resolve();
      await gate.promise;
    }
  };
  const action = pick(s)();
  await started.promise;
  s.topic('workspace.members.changed').next({ changed: true });
  gate.resolve();
  await assert.rejects(action);
  assert.equal(called, false);
});
