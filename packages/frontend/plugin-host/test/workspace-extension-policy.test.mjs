import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { Subject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const suspended = { code: 'permission_denied' };
const unavailable = { code: 'unavailable' };
const stale = { code: 'stale' };
const open = { otherwise: 'allow', rules: [] };
const hidden = { otherwise: 'allow', rules: [{ id, decision: 'restrict' }] };
const suggest = {
  otherwise: 'allow',
  rules: [{ id, decision: 'recommend', version: '1.0.0' }],
};
const w = { flavour: 'cloud', id: 'notes' };
const local = { ...w, flavour: 'local' };

function client(workspaceId = w.id) {
  const hints = new Set();
  const accounts = new Set();
  const state = {
    online: true,
    marker: 1,
    revision: null,
    policy: open,
    manage: true,
    generation: 1,
    gets: 0,
    applies: 0,
    access: 0,
    notice: events => {
      const before = [...hints];
      before.forEach(callback => events(callback));
    },
    changed: () => state.notice(callback => callback.changed(true)),
    ready: () => state.notice(callback => callback.ready()),
    disconnect: () => state.notice(callback => callback.offline()),
    logout() {
      state.generation++;
      const before = [...accounts];
      before.forEach(callback => callback());
    },
  };
  const target = { accountId: 'alice', workspaceId };
  const reply = (status, data) => ({
    ...target,
    result: {
      status,
      revision: state.revision,
      policy: state.policy,
      canManage: state.manage,
      ...data,
    },
  });
  const api = {
    target,
    origin: 'https://test.invalid',
    serverKey: 'https://test.invalid/a',
    same: () => state.generation === 1,
    watchAccount(end) {
      accounts.add(end);
      return () => accounts.delete(end);
    },
    async access() {
      state.access++;
      if (!state.online) throw new Error('Realtime offline');
      return {
        ...target,
        extensionPolicy: state.marker,
        access: { permissions: { Workspace_Read: true, Workspace_Sync: true } },
        ...state.override,
      };
    },
    subscribe(modern, events) {
      hints.add(events);
      state.modern = modern;
      if (!state.held) events.ready();
      return () => hints.delete(events);
    },
    async get() {
      state.gets++;
      if (state.defer) await state.defer.promise;
      return { ...reply('current'), ...state.changedReply };
    },
    async review(data) {
      return reply('review', {
        review: { reviewId: crypto.randomUUID(), connectionId: 'connection' },
        expiresAt: Date.now() + 60000,
        proposed: data.policy,
        ...state.proposal,
      });
    },
    async apply(data) {
      state.applies++;
      state.revision = crypto.randomUUID();
      state.policy = data.policy;
      state.changed();
      return reply('applied');
    },
  };
  return { hints, accounts, api, state };
}

function scenario(t, storage = memory(), remote = client()) {
  const { api, accounts, hints } = remote;
  const shows = [];
  const gate = new app.WorkspacePolicyGate(
    storage,
    async () => api,
    () => {}
  );
  const show = (workspace = w) =>
    gate.show(workspace, value => shows.push(value));
  t.after(() => {
    gate.show(undefined, () => {});
    assert.equal(hints.size, 0);
    assert.equal(accounts.size, 0);
  });
  return { ...remote, gate, shows, show };
}

test('published notes use the reader’s approval without opening a member session', async t => {
  const { gate, state, show, shows } = scenario(t);
  const published = { ...w, openOptions: { isSharedMode: true } };
  const build = { id, version: '1.0.0' };
  const signal = new AbortController().signal;
  show(published);
  gate.refresh();
  await gate.settled();
  assert.equal(gate.mode, 'published');
  assert.equal(state.access, 0);
  assert.deepEqual(shows, [true]);
  assert.equal(gate.client, undefined);
  assert.equal(gate.snapshot, undefined);
  gate.assert(build);
  assert.throws(() => gate.assert(build, true), suspended);
  await assert.rejects(gate.prepare(open, signal), stale);
  await assert.rejects(
    gate.source(local, build, signal, () => {}),
    suspended
  );
  show(local);
  await assert.rejects(
    gate.source(published, build, signal, () => {}),
    suspended
  );
  assert.equal(state.access, 0);

  // The matching ID gives no offline authorization for the actual workspace.
  state.online = false;
  show();
  await gate.settled();
  assert.equal(gate.mode, 'unavailable');
  assert.equal(shows.at(-1), false);
});

test('returning from a published page rechecks restrictions and drops late policy replies', async t => {
  const { gate, state, hints, accounts, show, shows } = scenario(t);
  const published = { ...w, openOptions: { isSharedMode: true } };
  const build = { id, version: '1.0.0' };
  state.defer = Promise.withResolvers();
  show();
  await setImmediate();
  assert.equal(state.gets, 1);
  show(published);
  state.defer.resolve();
  await setImmediate();
  assert.equal(hints.size, 0);
  assert.equal(accounts.size, 0);
  assert.equal(gate.mode, 'published');
  assert.equal(gate.snapshot, undefined);
  assert.deepEqual(shows, [false, true]);
  state.policy = hidden;
  show();
  assert.equal(shows.at(-1), false);
  assert.throws(() => gate.assert(build), unavailable);
  await gate.settled();
  assert.equal(state.gets, 2);
  assert.throws(() => gate.assert(build), suspended);
  const review = await gate.prepare(open, new AbortController().signal);
  show(published);
  assert.equal(review.signal.aborted, true);
  await assert.rejects(review.apply(), stale);
  assert.equal(state.applies, 0);
  assert.equal(hints.size, 0);
  assert.equal(accounts.size, 0);
});

test('the first open waits for verified identity, watch readiness and the latest view', async t => {
  const { gate, state, show, shows } = scenario(t);
  state.held = true;
  show();
  await setImmediate();
  assert.equal(gate.mode, 'checking');
  assert.equal(state.gets, 0);
  assert.throws(() => gate.assert({ id, version: '1.0.0' }), unavailable);
  const latest = [];
  gate.show(w, value => latest.push(value));
  state.ready();
  await gate.settled();
  assert.equal(gate.mode, 'ready');
  assert.deepEqual(shows, [false]);
  assert.deepEqual(latest, [false, true]);
  assert.equal(state.gets, 1);
});

test('mismatched replies and malformed snapshots stop delivery and do not become legacy', async t => {
  for (const change of [
    { override: { workspaceId: 'elsewhere' } },
    { override: { accountId: 'other' } },
    { override: { access: { permissions: { Workspace_Read: true } } } },
    { marker: 2 },
    { changedReply: { accountId: 'other' } },
    { changedReply: { result: { status: 'current', policy: open } } },
  ]) {
    const { gate, state, show, shows } = scenario(t);
    Object.assign(state, change);
    show();
    await gate.settled();
    assert.equal(gate.mode, 'unavailable');
    assert.equal(shows.includes(true), false);
  }
});

test('legacy needs two authenticated access answers and no prior policy marker', async t => {
  const storage = memory();
  const s = scenario(t, storage);
  s.state.marker = undefined;
  s.show();
  await s.gate.settled();
  assert.equal(s.gate.mode, 'legacy');
  assert.equal(s.state.access, 2);
  assert.equal(s.state.gets, 0);
  await assert.rejects(
    s.gate.prepare(hidden, new AbortController().signal),
    stale
  );
  s.state.marker = 1;
  s.gate.refresh();
  await s.gate.settled();
  assert.equal(s.gate.mode, 'ready');
  const rollback = scenario(t, storage);
  rollback.state.marker = undefined;
  rollback.show();
  await rollback.gate.settled();
  assert.equal(rollback.gate.mode, 'unavailable');
});

test('offline keeps only previously unrestricted approvals on the same origin and account', async t => {
  const storage = memory();
  const build = { id, version: '1.0.0' };
  const s = scenario(t, storage);
  s.show();
  await s.gate.settled();
  s.state.online = false;
  s.state.disconnect();
  assert.equal(s.gate.mode, 'offline');
  s.gate.assert(build);
  assert.throws(() => s.gate.assert(build, true), { code: 'offline' });
  await assert.rejects(
    s.gate.source(w, build, new AbortController().signal, () => {}),
    { code: 'offline' }
  );
  for (const other of ['account', 'origin', 'workspace', 'same']) {
    const next = scenario(t, storage);
    next.state.online = false;
    if (other === 'account') next.api.target.accountId = 'bob';
    if (other === 'origin') next.api.serverKey += '/other';
    if (other === 'workspace') next.api.target.workspaceId = 'other';
    next.show({ ...w, id: next.api.target.workspaceId });
    await next.gate.settled();
    assert.equal(next.gate.mode, other === 'same' ? 'offline' : 'unavailable');
  }
  s.state.logout();
  assert.equal(s.gate.mode, 'unavailable');
  assert.equal(s.shows.at(-1), false);
});

test('policy invalidation closes delivery synchronously even if the replacement request goes offline', async t => {
  const storage = memory();
  const { gate, state, shows, show } = scenario(t, storage);
  show();
  await gate.settled();
  assert.equal(shows.at(-1), true);
  state.online = false;
  state.changed();
  assert.equal(shows.at(-1), false);
  await gate.settled();
  assert.equal(gate.mode, 'unavailable');
  state.online = true;
  state.policy = suggest;
  gate.refresh();
  await gate.settled();
  assert.equal(gate.decision({ id, version: 'v1.0.0' }), 'recommend');
  assert.equal(gate.decision({ id, version: '1.0.1' }), 'restrict');
  state.disconnect();
  assert.equal(gate.mode, 'unavailable');
});

test('the same workspace ID on another object cannot receive a late response or review', async t => {
  const { gate, state, show, shows } = scenario(t);
  state.defer = Promise.withResolvers();
  show();
  await setImmediate();
  assert.equal(state.gets, 1);
  show(local);
  state.defer.resolve();
  await setImmediate();
  assert.equal(gate.mode, 'local');
  assert.deepEqual(shows, [false, true]);
  show();
  await gate.settled();
  const pending = await gate.prepare(suggest, new AbortController().signal);
  show({ ...w });
  assert.equal(pending.signal.aborted, true);
  await assert.rejects(pending.apply(), stale);
  assert.equal(state.applies, 0);
});

test('administrative changes verify the precise reviewed policy and active member, and dispatch once', async t => {
  const { gate, state, show } = scenario(t);
  const signal = new AbortController().signal;
  show();
  await gate.settled();
  state.proposal = { proposed: hidden };
  await assert.rejects(gate.prepare(suggest, signal), stale);
  state.proposal = undefined;
  const cancelled = new AbortController();
  const previous = await gate.prepare(suggest, cancelled.signal);
  cancelled.abort();
  await assert.rejects(previous.apply(), stale);
  const ready = await gate.prepare(suggest, signal);
  assert.deepEqual(ready.before, open);
  assert.deepEqual(ready.after, suggest);
  const revision = await ready.apply();
  await gate.settled();
  assert.equal(gate.snapshot.revision, revision);
  assert.equal(state.applies, 1);
  await assert.rejects(ready.apply(), stale);
  state.manage = false;
  state.changed();
  await gate.settled();
  await assert.rejects(gate.prepare(hidden, signal), stale);
});

test('a membership change pauses offline fallback until access is verified again', async t => {
  for (const marker of [1, undefined]) {
    const { state, gate, show } = scenario(t);
    state.marker = marker;
    show();
    await gate.settled();
    state.online = false;
    state.notice(listener => listener.changed(false));
    await gate.settled();
    assert.equal(gate.mode, 'unavailable');
    state.online = true;
    gate.refresh();
    await gate.settled();
    assert.equal(gate.mode, marker ? 'ready' : 'legacy');
  }
});

test('a remote source needs its own live policy, with no inherited approval or fallback', async t => {
  const { gate, state, hints, accounts } = scenario(t);
  const build = { id, version: '1.0.0' };
  for (const policy of [hidden, open]) {
    const caller = new AbortController();
    state.policy = policy;
    const pending = gate.source(w, build, caller.signal, () => caller.abort());
    if (policy === hidden) await assert.rejects(pending, suspended);
    else {
      await pending;
      assert.equal(caller.signal.aborted, false);
      state.changed();
      assert.equal(caller.signal.aborted, true);
    }
    caller.abort();
    assert.equal(hints.size, 0);
    assert.equal(accounts.size, 0);
  }
  state.marker = undefined;
  const end = new AbortController();
  await assert.rejects(
    gate.source(w, build, end.signal, () => end.abort()),
    unavailable
  );
  end.abort();
});

test('an active renderer is stopped before an open event and user grants remain intact', async t => {
  const page = await setupWorkbench(t, true);
  const { host, workspace, binding, entry, ctx } = page;
  const { api, state } = client(workspace.id);
  binding.set();
  const gate = host.useWorkspacePolicy(async () => api);
  t.after(() => binding.set());
  state.policy = hidden;
  const opened = [];
  const stop = binding.opened.subscribe(() => opened.push(ctx.signal.aborted));
  t.after(stop);
  const prior = host.storage.getItem('enabled:' + id);
  binding.set(workspace, 'first');
  binding.set(workspace, 'latest', true);
  assert.equal(binding.workspace, undefined);
  await gate.settled();
  assert.deepEqual(opened, [true]);
  assert.equal(binding.activeDocId, 'latest');
  assert.equal(binding.readOnly, true);
  assert.equal(entry.status, 'pending reload');
  assert.equal(host.policySuspended(entry), true);
  assert.equal(host.storage.getItem('enabled:' + id), prior);
  assert.equal(entry.source.enabled, true);
  assert.equal(host.enableIssues().has(id), true);
  await assert.rejects(host.enable(id, true), suspended);
  await assert.rejects(host.activate(id), unavailable);
  state.policy = open;
  state.changed();
  await gate.settled();
  assert.equal(host.reloadNeeded, true);
  assert.equal(ctx.signal.aborted, true);
});

test('a restriction stops required dependents without granting or installing recommendations', async t => {
  const host = createHost({}, app.Host);
  const { api, state } = client();
  const provider = fixture(dependencyId);
  const dependent = fixture(id, { dependencies: { [dependencyId]: '*' } });
  const suggested = fixture('org.example.suggested', {
    capabilities: ['workspace.write'],
  });
  suggested.enabled = suggested.installed = false;
  const sources = [provider, dependent, suggested];
  await host.load(sources);
  await host.start();
  for (const name of [dependencyId, id]) await host.activate(name);
  const gate = host.useWorkspacePolicy(async () => api);
  t.after(() => gate.show(undefined, () => {}));
  state.policy = {
    otherwise: 'allow',
    rules: [
      { id: dependencyId, decision: 'restrict' },
      { id: suggested.manifest.id, decision: 'recommend' },
    ],
  };
  gate.show(w, () => {});
  await gate.settled();
  assert.equal(host.entries.get(id).status, 'blocked');
  assert.equal(host.entries.get(dependencyId).status, 'pending reload');
  assert.equal(suggested.installed, false);
  assert.equal(suggested.enabled, false);
  assert.equal(host.enableIssues().has(dependencyId), true);
  assert.equal(host.checkChanges([dependencyId]).issues.length > 0, true);
  assert.equal(
    host.revisionIssues(dependencyId, {
      ...host.entries.get(dependencyId).manifest,
      version: '2.0.0',
    }).length > 0,
    true
  );
});

test('a first unknown policy defers startup without losing its activation on recovery', async t => {
  const host = createHost({}, app.Host);
  const { api, state } = client();
  let calls = 0;
  await host.load([
    fixture(
      id,
      { activation: ['onStartup'] },
      {
        activate() {
          calls++;
        },
      }
    ),
  ]);
  state.online = false;
  const gate = host.useWorkspacePolicy(async () => api);
  t.after(() => {
    gate.show(undefined, () => {});
    host.entries.get(id).lifetime.dispose();
  });
  gate.show(w, () => {});
  await host.start();
  assert.equal(gate.mode, 'unavailable');
  assert.equal(calls, 0);
  state.online = true;
  gate.refresh();
  await gate.settled();
  await setImmediate();
  assert.equal(calls, 1);
  gate.refresh();
  await gate.settled();
  await setImmediate();
  assert.equal(calls, 1);
});
test('an uncertain policy write invalidates an open offline marker until a fresh read', async t => {
  const { gate, state, show, api } = scenario(t);
  show();
  await gate.settled();
  const held = Promise.withResolvers();
  api.apply = async data => {
    state.revision = crypto.randomUUID();
    state.policy = data.policy;
    await held.promise;
    throw new Error('Realtime offline');
  };
  const reviewed = await gate.prepare(hidden, new AbortController().signal);
  const pending = reviewed.apply();
  state.online = false;
  state.disconnect();
  assert.equal(gate.mode, 'unavailable');
  held.resolve();
  await assert.rejects(pending, /offline/);
  assert.equal(gate.mode, 'unavailable');
  state.online = true;
  gate.refresh();
  await gate.settled();
  assert.equal(gate.decision({ id, version: '1.0.0' }), 'restrict');
});

test('policy changes stop pending imports and their loading dependents before configuration', async t => {
  for (const restricted of [id, dependencyId]) {
    const host = createHost({}, app.Host);
    const { api, state } = client();
    const gate = host.useWorkspacePolicy(async () => api);
    t.after(() => gate.show(undefined, () => {}));
    gate.show(w, () => {});
    await gate.settled();
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const dependent = fixture(id, { dependencies: { [dependencyId]: '*' } });
    dependent.load = async () => {
      entered.resolve();
      await release.promise;
      return {};
    };
    const loading = host.load([fixture(dependencyId), dependent]);
    await entered.promise;
    state.policy = {
      otherwise: 'allow',
      rules: [{ id: restricted, decision: 'restrict' }],
    };
    state.changed();
    await gate.settled();
    release.resolve();
    await loading;
    assert.equal(host.entries.get(id).lifetime.disposed, true);
    assert.equal(
      host.entries.get(id).status,
      restricted === id ? 'pending reload' : 'blocked'
    );
  }
});

test('a remote source rechecks every required build against the same source policy', async t => {
  const { gate, state } = scenario(t);
  state.policy = hidden;
  const end = new AbortController();
  await assert.rejects(
    gate.source(
      w,
      { id: dependencyId, version: '1.0.0' },
      end.signal,
      () => end.abort(),
      [{ id, version: '1.0.0' }]
    ),
    suspended
  );
  end.abort();
});

test('personal membership notices gate the affected account while ordinary roster updates leave the inviter active', async t => {
  const { workspace, server } = await collaboration(t, { personal: true });
  for (const personal of [true, false]) {
    const streams = new Map();
    server.realtime.subscribe = (name, input, options) => {
      assert.equal(options.endOnDisconnect, true);
      assert.equal(input.workspaceId, workspace.id);
      assert(!('accountId' in input));
      const key = input.self ? 'mine' : name;
      assert(!streams.has(key));
      const stream = new Subject();
      streams.set(key, stream);
      return stream;
    };
    const client = app.workspacePolicyAdapter(workspace);
    const events = [];
    const stop = client.subscribe(
      true,
      {
        ready: () => events.push('ready'),
        changed: policy => events.push(policy ? 'policy' : 'access'),
        failed: () => events.push('failed'),
        offline: () => events.push('offline'),
      },
      personal
    );
    const broad = streams.get('workspace.access.changed');
    const policy = streams.get('workspace.extensions.changed');
    const own = streams.get('mine');
    assert.equal(!!own, personal);
    broad.next({ type: 'ready' });
    policy.next({ type: 'ready' });
    if (personal) {
      assert.deepEqual(events, []);
      own.next({ type: 'ready' });
    }
    assert.deepEqual(events, ['ready']);
    const refresh = {
      changed: true,
      reason: 'members-updated',
      personalAccessEvents: true,
    };
    broad.next(refresh);
    if (personal) {
      assert.deepEqual(events, ['ready']);
      own.next({ changed: true, reason: 'member-role-changed' });
    }
    assert.deepEqual(events, ['ready', 'access']);
    broad.next({ changed: true, reason: 'members-updated' });
    policy.next(refresh);
    (own ?? broad).complete();
    assert.deepEqual(events, [
      'ready',
      'access',
      'access',
      'policy',
      'offline',
    ]);
    stop();
    for (const stream of streams.values()) assert(!stream.observed);
  }
});
