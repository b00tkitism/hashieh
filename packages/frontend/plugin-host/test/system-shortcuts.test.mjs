import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { loadModule } from './load-module.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const grant = 'shortcuts.system';
const command = 'test.hotkey';
const key = '$mod+Shift+F8',
  other = '$mod+Shift+F9';
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const { DesktopShortcuts } = await loadModule('../src/desktop-shortcuts.ts');
const uuid = () => crypto.randomUUID();

function page() {
  const view = new EventEmitter();
  view.isDestroyed = () => false;
  return view;
}
function system() {
  const held = new Map();
  const api = new DesktopShortcuts({
    register: (accelerator, pressed) => {
      if (held.has(accelerator)) return false;
      held.set(accelerator, pressed);
      return true;
    },
    unregister: accelerator => held.delete(accelerator),
  });
  const owner = page();
  return { api, owner, held, ipc: request => api.handle(owner, request) };
}
test('desktop IPC isolates page leases, rejects arbitrary keys and never replaces on failure', async t => {
  const { api, owner, held, ipc } = system();
  t.after(() => owner.emit('destroyed'));
  const stranger = page();
  const id = uuid(),
    bind = { id, type: 'bind', keybinding: key };
  for (const keybinding of [
    'F8',
    '$mod+F8',
    'Alt+Shift+X',
    'Control+Shift+F8',
    '$mod+Shift+F13',
    'A',
    '$mod+Alt+Shift+F1',
    '$mod+Shift+F8 A',
    '$mod+Alt+Shift+Z\n',
  ]) {
    assert.equal(await ipc({ ...bind, keybinding }), 'unavailable', keybinding);
  }
  assert.equal(held.size, 0);
  assert.equal(await ipc(bind), 'bound');
  const next = ipc({ id, type: 'wait' });
  assert.equal(await api.handle(stranger, { type: 'wait', id }), 'closed');
  assert.equal(await api.handle(stranger, { type: 'release', id }), 'closed');
  assert.equal(
    await api.handle(stranger, {
      ...bind,
      replace: id,
      id: uuid(),
      keybinding: other,
    }),
    'closed'
  );
  assert.equal(await ipc({ ...bind, id: uuid(), replace: id }), 'conflict');
  const press = held.get('CommandOrControl+Shift+F8');
  press();
  press();
  assert.equal(await next, 'pressed');
  const waiting = ipc({ id, type: 'wait' });
  const replacement = uuid();
  assert.equal(
    await ipc({ ...bind, id: replacement, replace: id, keybinding: other }),
    'bound'
  );
  assert.equal(await waiting, 'closed');
  assert.deepEqual([...held.keys()], ['CommandOrControl+Shift+F9']);
  press();
  owner.emit('did-start-navigation', {}, 'ignored', true, true);
  owner.emit('did-start-navigation', {}, 'ignored', false, false);
  assert.equal(held.size, 1);
  owner.emit('did-start-navigation', {}, 'new-page', false, true);
  assert.equal(held.size, 0);
  assert.equal(owner.listenerCount('destroyed'), 0);
});
test('a crashed renderer frees only its own system keys and closes the outstanding request', async t => {
  const { api, owner, held, ipc } = system();
  const second = page();
  t.after(() => {
    owner.emit('destroyed');
    second.emit('destroyed');
  });
  const id = uuid();
  assert.equal(await ipc({ id, type: 'bind', keybinding: key }), 'bound');
  assert.equal(
    await api.handle(second, { id: uuid(), type: 'bind', keybinding: other }),
    'bound'
  );
  const waiting = ipc({ id, type: 'wait' });
  owner.emit('render-process-gone');
  assert.equal(await waiting, 'closed');
  assert.equal(held.size, 1);
  second.emit('destroyed');
  assert.equal(held.size, 0);
});
async function setup(t, cloud = false, { native = true, review, run } = {}) {
  const sys = system();
  const prompts = [],
    requests = [];
  const state = { accept: true, calls: 0 };
  const source = await setupWorkbench(t, cloud, [grant], {
    manifest: { platforms: ['web', 'desktop'], capabilities: [grant] },
    hostOptions: {
      platform: native ? 'desktop' : 'web',
      confirmChange: async proposal => {
        prompts.push(proposal);
        return review ? review(proposal) : state.accept;
      },
      systemShortcut: native
        ? async message => {
            requests.push(message);
            return sys.ipc(message);
          }
        : undefined,
    },
  });
  const { ctx, ws } = source;
  const keys = ctx.systemShortcuts;
  const add = () =>
    ctx.commands.add({
      id: command,
      title: 'میان‌بر',
      run: () => {
        state.calls++;
        return run?.();
      },
    });
  const action = add();
  t.after(() => sys.owner.emit('destroyed'));
  return {
    ...source,
    ...sys,
    state,
    prompts,
    requests,
    keys,
    add,
    action,
    request: (binding = key, options) =>
      keys.request(ws, command, binding, options),
    press: () => sys.held.values().next().value(),
    current: () => keys.current(command),
    release: () => keys.release(command),
  };
}
test('only desktop app commands with a currently granted registration may be approved', async t => {
  const web = await setup(t, false, { native: false });
  await assert.rejects(web.request(), { code: 'unavailable' });
  const s = await setup(t);
  await assert.rejects(s.keys.request(s.ws, 'other.hotkey', key), denied);
  await assert.rejects(s.request('Shift+F8'), invalid);
  await assert.rejects(s.request(key, { silent: true }), invalid);
  s.grant(grant, false);
  await assert.rejects(s.request(), denied);
  assert.throws(s.current, denied);
  assert.equal(s.prompts.length, 0);
  assert.equal(s.held.size, 0);
});
test('fresh confirmation for replacement, original preserved on decline or native conflict', async t => {
  const s = await setup(t);
  s.state.accept = false;
  assert.equal(await s.request(), 'cancelled');
  assert.equal(s.held.size, 0);
  s.state.accept = true;
  assert.equal(await s.request(), 'registered');
  assert.equal(s.current(), key);
  s.press();
  await tick();
  assert.equal(s.state.calls, 1);
  s.state.accept = false;
  assert.equal(await s.request(other), 'cancelled');
  assert.equal(s.current(), key);
  assert.deepEqual(s.prompts.at(-1).command, { id: command, name: 'میان‌بر' });
  assert.match(s.prompts.at(-1).before, /F8$/);
  assert.match(s.prompts.at(-1).after, /F9$/);
  s.state.accept = true;
  s.held.set('CommandOrControl+Shift+F9', () => {});
  assert.equal(await s.request(other), 'conflict');
  assert.equal(s.current(), key);
  s.held.delete('CommandOrControl+Shift+F9');
  assert.equal(await s.request(other), 'registered');
  assert.equal(s.current(), other);
  assert.equal(s.held.size, 1);
  s.release();
  s.release();
  assert.equal(s.held.size, 0);
  assert.equal(s.current(), null);
});
test('native, note, extension and subsequent local assignments take priority', async t => {
  const s = await setup(t);
  const local = s.host.shortcuts;
  local.app = () => [{ binding: 'Control+Shift+F8 A', title: 'App' }];
  assert.equal(await s.request(), 'conflict');
  local.app = () => [];
  const previous = s.ctx.commands.add({
    id: 'test.local',
    title: 'local',
    keybinding: key,
    run() {},
  });
  assert.equal(await s.request(), 'conflict');
  previous.dispose();
  assert.equal(await s.request(), 'registered');
  local.choose(command, 'Shift+Control+F8');
  assert.equal(s.current(), null);
  assert.equal(s.held.size, 0);
  assert.equal(s.prompts.length, 1);
});
test('revocation, abort, command removal, stop and workspace closure unregister immediately', async t => {
  for (const reason of [
    'grant',
    'abort',
    'remove',
    'stop',
    'workspace',
    'account',
    'membership',
  ]) {
    const s = await setup(t, true);
    const end = new AbortController();
    assert.equal(
      await s.request(key, { signal: end.signal }),
      'registered',
      reason
    );
    const late = s.held.values().next().value;
    switch (reason) {
      case 'grant':
        s.grant(grant, false);
        break;
      case 'abort':
        end.abort();
        break;
      case 'remove':
        s.action.dispose();
        s.add();
        break;
      case 'stop':
        s.entry.lifetime.dispose();
        break;
      case 'workspace':
        s.host.binding.set();
        break;
      case 'account':
        s.server.account$.next({ id: 'bob' });
        break;
      case 'membership':
        s.topic('workspace.access.changed').next({ changed: true });
        break;
    }
    assert.equal(s.held.size, 0, reason);
    assert.equal(s.host.shortcuts.system.size, 0, reason);
    late();
    await tick();
    assert.equal(s.state.calls, 0, reason);
  }
});
test('a changed handler or a denied cloud workspace cannot inherit a pending approval', async t => {
  for (const what of ['replace', 'access', 'release']) {
    const s = await setup(t, true, {
      review: async () => {
        if (what === 'replace') {
          s.action.dispose();
          s.add();
        } else if (what === 'release') s.release();
        else s.server.access.permissions.Workspace_Read = false;
        return true;
      },
    });
    await assert.rejects(s.request(), what === 'access' ? denied : stale);
    assert.equal(s.held.size, 0);
  }
});
test('ordinary quota notices preserve review and binding, each cloud press rechecks access', async t => {
  const notify = () =>
    s
      .topic('workspace.access.changed')
      .next({ changed: true, reason: 'quota-state-changed' });
  const s = await setup(t, true, {
    review: async () => {
      notify();
      return true;
    },
  });
  assert.equal(await s.request(), 'registered');
  notify();
  s.press();
  await tick();
  assert.equal(s.state.calls, 1);
  s.server.access.permissions.Workspace_Sync = false;
  s.press();
  await tick();
  assert.equal(s.state.calls, 1);
  assert.equal(s.held.size, 0);
});
test('a long command keeps its lease but repeated presses do not enqueue callbacks', async t => {
  const work = Promise.withResolvers();
  const s = await setup(t, false, { run: () => work.promise });
  assert.equal(await s.request(), 'registered');
  s.press();
  await tick();
  const id = s.requests.find(q => q.type === 'bind').id;
  s.api.bindings.get(id).wait('renew');
  await tick();
  s.press();
  await tick();
  assert.equal(s.current(), key);
  assert.equal(s.state.calls, 1);
  assert.equal(s.requests.filter(q => q.type === 'wait').length, 4);
  work.resolve();
  await tick();
  s.press();
  await tick();
  assert.equal(s.state.calls, 2);
});
