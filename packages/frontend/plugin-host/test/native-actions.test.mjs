import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

import { loadModule } from './load-module.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const { DesktopActions } = await loadModule('../src/desktop-actions.ts');
const grant = 'native.actions',
  share = 'files.shared';
const command = 'test.native';
const denied = { code: 'permission_denied' };
const unavailable = { code: 'unavailable' };
const stale = { code: 'stale' };
const conflict = { code: 'conflict' };
const invalid = { code: 'invalid' };
const title = 'کنش · Test';
const uuid = () => crypto.randomUUID();

function page() {
  const sender = new EventEmitter();
  sender.isDestroyed = () => false;
  return sender;
}
function desktop(t) {
  const badge = { value: 0, supported: true };
  const native = new DesktopActions(
    {
      getBadgeCount: () => badge.value,
      setBadgeCount: count => {
        if (!badge.supported) return false;
        badge.value = count;
        return true;
      },
    },
    'darwin'
  );
  const view = page();
  const changes = [];
  const stop = native.watchTray(() => changes.push(native.trayItems()));
  const send = message => native.handle(view, message);
  t.after(() => {
    stop();
    view.emit('destroyed');
  });
  return { badge, native, view, send, changes, stop };
}

test('the Electron broker isolates registrations by page and tears down the exact tray item on disabling the tray', async t => {
  const s = desktop(t);
  const stranger = page();
  const bind = {
    type: 'bind',
    kind: 'tray',
    id: uuid(),
    plugin: 'org.example.test',
    command,
    title,
  };
  const { id } = bind;
  for (const malformed of [
    { title: 'a\nb' },
    { title: '\u202e' },
    { plugin: '../private' },
    { command: 'a/b' },
    { kind: 'shortcut' },
  ])
    assert.equal(
      (await s.send({ ...bind, ...malformed })).status,
      'unavailable'
    );
  assert.equal((await s.send(bind)).status, 'bound');
  assert.equal(
    (await s.native.handle(stranger, { ...bind, id: uuid() })).status,
    'conflict'
  );
  const next = s.send({ type: 'wait', id });
  for (const type of ['wait', 'release'])
    assert.equal(
      (await s.native.handle(stranger, { type, id })).status,
      'closed'
    );
  const [row] = s.native.trayItems();
  assert.equal(row.label, 'org.example.test · ' + title);
  row.click();
  assert.equal((await next).status, 'pressed');
  const pending = s.send({ type: 'wait', id });
  s.stop();
  assert.equal((await pending).status, 'closed');
  row.click();
  assert.equal(s.native.trayItems().length, 0);
  assert.equal((await s.send(bind)).status, 'unavailable');
  assert.equal(s.view.listenerCount('destroyed'), 0);
});

test('app badges never displace a native count and release only the displayed value', async t => {
  const { badge, send, view } = desktop(t);
  const bind = { type: 'bind', kind: 'badge', id: uuid(), count: 8 };
  for (const count of [NaN, -1, 0, 1.5, 100])
    assert.equal((await send({ ...bind, count })).status, 'unavailable');
  badge.value = 12;
  assert.equal((await send(bind)).status, 'conflict');
  assert.equal(badge.value, 12);
  badge.value = 0;
  badge.supported = false;
  assert.equal((await send(bind)).status, 'unavailable');
  badge.supported = true;
  assert.equal((await send(bind)).status, 'bound');
  assert.equal(badge.value, 8);
  assert.equal((await send({ ...bind, id: uuid() })).status, 'conflict');
  const waiting = send({ type: 'wait', id: bind.id });
  view.emit('did-start-navigation', {}, 'ignore', true, true);
  assert.equal(badge.value, 8);
  view.emit('did-start-navigation', {}, 'new-page', false, true);
  assert.equal((await waiting).status, 'closed');
  assert.equal(badge.value, 0);
  assert.equal((await send({ ...bind, id: uuid() })).status, 'bound');
  badge.value = 17;
  view.emit('render-process-gone');
  assert.equal(badge.value, 17);
});

async function setup(t, cloud = false, where = 'desktop') {
  const sys = desktop(t);
  const requests = [],
    prompts = [];
  const state = { approve: true, calls: 0 };
  const source = await setupWorkbench(t, cloud, [grant, share], {
    manifest: {
      platforms: ['web', 'desktop', 'android'],
      capabilities: [grant, share],
    },
    hostOptions: {
      platform: where,
      confirmChange: async proposal => {
        prompts.push(proposal);
        await state.review?.(proposal);
        return state.approve;
      },
      nativeActions:
        where === 'web'
          ? undefined
          : {
              scheme: 'affine-test',
              async send(message) {
                requests.push(message);
                if (state.send) return state.send(message);
                return sys.send(message);
              },
            },
    },
  });
  const { ctx, ws } = source;
  const api = ctx.nativeActions;
  const add = () =>
    ctx.commands.add({
      id: command,
      title,
      run: (...args) => {
        assert.deepEqual(args, []);
        state.calls++;
        return state.run?.();
      },
    });
  const action = add();
  return {
    ...sys,
    ...source,
    requests,
    prompts,
    state,
    add,
    action,
    api,
    ask: (kind = 'deepLink', options = {}) =>
      api.requestAction(ws, { kind, commandId: command, ...options }),
    count: (count = 6, options) => api.requestBadge(ws, count, options),
    file: options => api.requestSharedFile(ws, options),
    press: () => sys.native.trayItems()[0].click(),
    open: url => sys.native.receive(url, 'affine-test'),
  };
}

test('unsupported platforms return an explicit support matrix and reject native requests without UI', async t => {
  const s = await setup(t, false, 'web');
  assert.deepEqual(await s.api.availability(), {
    tray: false,
    shortcut: false,
    badge: false,
    deepLink: false,
    sharedFile: false,
  });
  for (const run of [s.ask, s.count, s.file])
    await assert.rejects(run(), unavailable);
  assert.deepEqual(s.prompts, []);
});

test('only active owned commands and exact typed controls can be requested', async t => {
  const s = await setup(t);
  for (const count of [0, 100, 1.2, '9'])
    await assert.rejects(s.count(count), invalid);
  await assert.rejects(s.ask('native'), invalid);
  await assert.rejects(s.ask('deepLink', { url: 'any' }), invalid);
  await assert.rejects(s.ask('tray', { commandId: 'not.mine' }), denied);
  await assert.rejects(s.file({ path: 'private' }), invalid);
  await assert.rejects(s.ask('shortcut'), unavailable);
  await assert.rejects(s.file(), unavailable);
  s.grant(grant, false);
  await assert.rejects(s.ask(), denied);
  await assert.rejects(s.count(), denied);
  assert.equal((await s.api.availability()).deepLink, false);
  s.grant(share, false);
  await assert.rejects(s.file(), denied);
  assert.deepEqual(s.prompts, []);
});

test('a deep link is exact, parameterless and reviewed again for every external launch', async t => {
  const s = await setup(t);
  s.state.approve = false;
  assert.equal(await s.ask(), null);
  s.state.approve = true;
  const handle = await s.ask();
  const url =
    'affine-test://plugin/' + s.entry.manifest.id + '/action/' + command;
  assert.equal(handle.url, url);
  assert.deepEqual(s.prompts.at(-1).command, { id: command, name: title });
  await assert.rejects(s.ask(), conflict);
  for (const bad of [
    url + '/',
    url + '?state=bad',
    url + '#data',
    url.replace('/action/', '/callback/'),
    url.replace('affine-test', 'https'),
    url.replace('test.native', '%74est.native'),
  ])
    assert.equal(s.open(bad), false);
  s.state.approve = false;
  assert(s.open(url));
  await tick();
  assert.equal(s.prompts.at(-1).action, 'run');
  assert.equal(s.state.calls, 0);
  s.state.approve = true;
  s.open(url);
  s.open(url);
  await tick();
  assert.equal(s.state.calls, 1);
  assert.equal(s.prompts.filter(p => p.action === 'run').length, 2);
  handle.dispose();
  handle.dispose();
  assert(handle.signal.aborted);
  assert.equal(s.open(url), false);
});

test('tray and badge leases are independent and each releases its own resource', async t => {
  const s = await setup(t);
  const tray = await s.ask('tray');
  assert.equal(tray.url, undefined);
  const badge = await s.count();
  assert.equal(s.badge.value, 6);
  s.press();
  await tick();
  assert.equal(s.state.calls, 1);
  assert.deepEqual(
    s.prompts.map(p => p.action),
    ['tray', 'badge']
  );
  badge.dispose();
  assert.equal(s.badge.value, 0);
  assert.equal(s.native.trayItems().length, 1);
  s.stop();
  await tick();
  assert(tray.signal.aborted);
});

test('no delayed native reply can authorize an aborted binding', async t => {
  const s = await setup(t);
  const held = Promise.withResolvers();
  const stop = new AbortController();
  s.state.send = async message => {
    if (message.type === 'bind') await held.promise;
    return s.send(message);
  };
  const request = s.ask('tray', { signal: stop.signal });
  await tick();
  assert.equal(s.requests.at(-1).type, 'bind');
  stop.abort();
  await assert.rejects(request, { name: 'AbortError' });
  held.resolve();
  await tick();
  assert.equal(s.native.trayItems().length, 0);
});

test('stop, command replacement, account and grant transitions all detach visible native actions', async t => {
  for (const reason of [
    'command',
    'stop',
    'account',
    'session',
    'grant',
    'membership',
    'abort',
  ]) {
    const s = await setup(t, true);
    const end = new AbortController();
    const lease = await s.ask('tray', { signal: end.signal });
    const late = s.native.trayItems()[0].click;
    switch (reason) {
      case 'command':
        s.action.dispose();
        s.add();
        break;
      case 'stop':
        s.entry.lifetime.dispose();
        break;
      case 'account':
        s.server.account$.next({ id: 'bob' });
        break;
      case 'session':
        s.binding.set();
        break;
      case 'grant':
        s.grant(grant, false);
        break;
      case 'membership':
        s.topic('workspace.members.changed').next({ changed: true });
        break;
      case 'abort':
        end.abort();
        break;
    }
    late();
    await tick();
    assert(lease.signal.aborted, reason);
    assert.equal(s.native.trayItems().length, 0, reason);
    assert.equal(s.state.calls, 0, reason);
  }
});

test('external approvals cannot move to a replacement command and cloud delivery requires fresh membership', async t => {
  const s = await setup(t, true);
  const link = await s.ask();
  s.state.review = proposal => {
    if (proposal.action === 'run') {
      s.action.dispose();
      s.add();
    }
  };
  s.open(link.url);
  await tick();
  assert(link.signal.aborted);
  assert.equal(s.state.calls, 0);
  const tray = await s.ask('tray');
  s.topic('workspace.access.changed').next({
    changed: true,
    reason: 'quota-state-changed',
  });
  assert(!tray.signal.aborted);
  s.server.access.permissions.Workspace_Sync = false;
  s.press();
  await tick();
  assert.equal(s.state.calls, 0);
  assert(tray.signal.aborted);
  await assert.rejects(s.ask(), denied);
});

function offer(s) {
  const text = 'اشتراک · Test';
  const bytes = Buffer.from(text);
  const metadata = {
    status: 'incoming',
    id: uuid(),
    name: 'فایل.txt',
    mime: 'text/plain',
    size: bytes.length,
  };
  const reply = {
    status: 'read',
    id: metadata.id,
    data: bytes.toString('base64'),
  };
  const state = { metadata, reply, pending: true };
  s.state.send = async message => {
    switch (message.type) {
      case 'support':
        return {
          status: 'support',
          available: { sharedFile: true, deepLink: true, shortcut: true },
        };
      case 'incoming':
        return state.pending ? state.metadata : { status: 'empty' };
      case 'read':
        assert.equal(message.id, metadata.id);
        await state.beforeRead?.();
        state.pending = false;
        return state.reply;
      default:
        throw new Error('content://private');
    }
  };
  return { ...state, text, seen: state };
}

test('only a reviewed incoming file reaches a caller, once and without a URI', async t => {
  const s = await setup(t, false, 'android');
  const { text, metadata } = offer(s);
  assert.equal((await s.api.availability()).sharedFile, true);
  s.state.approve = false;
  assert.equal(await s.file(), null);
  assert.equal(s.requests.filter(r => r.type === 'read').length, 0);
  s.state.approve = true;
  const file = await s.file();
  assert.equal(file.name, metadata.name);
  assert.equal(file.type, metadata.mime);
  assert.equal(await file.text(), text);
  assert(!('path' in file));
  assert(!('id' in s.prompts.at(-1)));
  assert.equal(await s.file(), null);
  assert.equal(s.requests.filter(r => r.type === 'read').length, 1);
});

test('file requests refuse invalid metadata, oversized data, stale IDs and private provider failures', async t => {
  const s = await setup(t, false, 'android');
  const { metadata, seen } = offer(s);
  for (const name of ['../test.txt', 'file\u202e.txt', '/tmp/file']) {
    seen.metadata = { ...metadata, name };
    await assert.rejects(s.file(), unavailable);
  }
  seen.metadata = { ...metadata, size: 4 * 1024 * 1024 + 1 };
  await assert.rejects(s.file(), { code: 'limit' });
  assert.equal(s.prompts.length, 0);
  seen.metadata = metadata;
  seen.reply = { status: 'stale' };
  await assert.rejects(s.file(), stale);
  const second = offer(s);
  second.seen.reply = { ...second.reply, id: uuid() };
  await assert.rejects(s.file(), unavailable);
  const third = offer(s);
  third.seen.beforeRead = () => {
    throw new Error('content://private');
  };
  await assert.rejects(
    s.file(),
    error => error.code === 'unavailable' && !error.message.includes('private')
  );
});

test('file access is checked before platform reads and once more after a provider returns', async t => {
  const s = await setup(t, true, 'android');
  const { seen } = offer(s);
  s.state.review = () => s.grant(share, false);
  await assert.rejects(s.file());
  assert.equal(s.requests.filter(item => item.type === 'read').length, 0);
  s.grant(share, true);
  s.state.review = undefined;
  seen.beforeRead = () => {
    s.server.access.permissions.Workspace_Read = false;
  };
  await assert.rejects(s.file(), denied);
});

test('foregrounding the native app waits for visibility, ends on cancellation and expires while hidden', async () => {
  const { awaitNativeVisibility } = await loadModule(
    '../src/native-action-visibility.ts'
  );
  const screen = new EventTarget();
  const end = new AbortController();
  screen.visibilityState = 'hidden';
  const started = awaitNativeVisibility(end.signal, screen);
  screen.visibilityState = 'visible';
  screen.dispatchEvent(new Event('visibilitychange'));
  assert.equal(await started, true);
  screen.visibilityState = 'hidden';
  assert.equal(await awaitNativeVisibility(end.signal, screen, 5), false);
  const called = awaitNativeVisibility(end.signal, screen);
  end.abort();
  assert.equal(await called, false);
});

test('a concurrent file request cannot reopen the provider or revise a pending review', async t => {
  const s = await setup(t, false, 'android');
  const { metadata } = offer(s);
  const held = Promise.withResolvers();
  s.state.review = () => held.promise;
  const waiting = s.file();
  await tick();
  await assert.rejects(s.file(), { code: 'busy' });
  assert.equal(s.requests.filter(item => item.type === 'incoming').length, 1);
  held.resolve();
  assert.equal((await waiting).name, metadata.name);
});

test('Android launcher presses require a fresh decision and a disposed command cannot receive a pending approval', async t => {
  const s = await setup(t, false, 'android');
  let listener;
  const statuses = {
    status: 'support',
    available: { deepLink: true, shortcut: true, sharedFile: true },
  };
  s.state.send = async message => {
    switch (message.type) {
      case 'support':
        return statuses;
      case 'bind':
        assert.equal(message.kind, 'shortcut');
        assert.equal(message.command, command);
        assert.equal(message.title, title);
        return { status: 'bound' };
      case 'wait':
        listener = Promise.withResolvers();
        return listener.promise;
      case 'release':
        listener?.resolve({ status: 'closed' });
        return { status: 'closed' };
      default:
        throw new Error('Unexpected request');
    }
  };
  const lease = await s.ask('shortcut');
  assert.equal(lease.url, undefined);
  listener.resolve({ status: 'pressed' });
  await tick();
  assert.equal(s.state.calls, 1);
  assert.equal(s.prompts.at(-1).action, 'run');
  const held = Promise.withResolvers();
  s.state.review = () => held.promise;
  listener.resolve({ status: 'pressed' });
  await tick();
  assert.equal(s.prompts.filter(row => row.action === 'run').length, 2);
  lease.dispose();
  held.resolve();
  await tick();
  assert.equal(s.state.calls, 1);
  assert(lease.signal.aborted);
});
