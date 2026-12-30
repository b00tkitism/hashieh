import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const {
  Host,
  PluginError,
  accessHistory,
  acceptedWrites,
  auditVisible,
  recordAccess,
  auditActivation,
  confirmedChange,
  database,
  read,
  transact,
} = await loadModule('./access-audit-fixture.ts');
const key = 'host:access-audit:v1';
const initial = { kind: 'external', status: 'started' };
const privateText = 'SYNTHETIC-PRIVATE-1234';

async function setup(t, options = {}, manifest = {}) {
  const host = createHost(options, Host);
  host.account = crypto.randomUUID();
  await host.load([
    fixture(
      id,
      {
        version: 'v2.3.4-test+secret',
        sdkVersion: '1.1.0',
        capabilities: ['net', 'notes.read'],
        optionalCapabilities: ['storage'],
        hosts: ['audit.example.test', 'redirect.example.test'],
        ...manifest,
      },
      { activate: ctx => ctx }
    ),
  ]);
  assert(host.entries.has(id), host.errors.join(', '));
  await host.start();
  const ctx = await host.activate(id);
  const entry = host.entries.get(id);
  t.after(() => entry.lifetime.dispose());
  const history = accessHistory(host, entry);
  const db = database(host.dataAccount, id);
  const raw = async () => {
    await acceptedWrites(db);
    return (await transact(db, 'readonly', store => read(store.get(key))))
      .value;
  };
  const items = async () => (await history.read()).items;
  const start = (activity = initial) => recordAccess(host, entry, activity);
  return { host, entry, ctx, history, db, items, raw, start };
}

test('required activation is distinct from optional approvals, refusals and revocations', async t => {
  let decision = false;
  const { host, entry, ctx, items, raw } = await setup(t, {
    askPermission: async () => decision,
  });
  assert(ctx.env.supports('access-audit'));
  assert.equal(ctx.accessHistory, undefined);
  auditActivation(host, entry);
  const first = await items();
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, 'activation');
  assert.equal(first[0].status, 'granted');
  assert.equal(first[0].version, '2.3.4');
  assert.deepEqual(first[0].permissions, ['net', 'notes.read']);
  assert.equal(await host.grants.request(entry, 'storage'), false);
  decision = true;
  assert.equal(await host.grants.request(entry, 'storage', true), true);
  host.grants.set(entry, ['storage'], false);
  assert.equal(host.grants.has(entry, 'storage'), false);
  host.grants.set(entry, ['notes.read'], false);
  assert.deepEqual(
    (await items())
      .slice(0, 4)
      .map(row => [row.kind, row.status, row.permissions]),
    [
      ['permission', 'revoked', ['notes.read']],
      ['permission', 'revoked', ['storage']],
      ['permission', 'granted', ['storage']],
      ['permission', 'refused', ['storage']],
    ]
  );
  assert(!JSON.stringify(await raw()).includes('secret'));
});

test('host-specific approval, cancellation and errors are recorded without request metadata', async t => {
  const { host, entry, items, raw } = await setup(
    t,
    {
      askPermission: async ({ permission }) => {
        if (permission === 'storage') throw new Error(privateText);
        return true;
      },
    },
    { hosts: ['*'] }
  );
  assert.equal(
    await host.grants.request(
      entry,
      new URL('https://audit.example.test:8443/path?token=' + privateText)
    ),
    true
  );
  host.grants.set(entry, ['net:audit.example.test:8443'], false);
  await assert.rejects(host.grants.request(entry, 'storage'), {
    message: privateText,
  });
  const rows = await items();
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[1].status, 'revoked');
  assert.deepEqual(rows[1].hosts, ['audit.example.test:8443']);
  assert.deepEqual(rows[2].permissions, ['net']);
  assert.equal(rows[2].status, 'granted');
  assert(!JSON.stringify(await raw()).includes(privateText));
});

test('web redirects, failures, denied sockets and invalid external addresses never store credentials, paths or query strings', async t => {
  let count = 0;
  const opened = [];
  const { ctx, items, raw, host, entry } = await setup(t, {
    openExternal: url => opened.push(url),
  });
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    const response = new Response(privateText, {
      status: count === 1 ? 200 : 503,
    });
    if (count === 1)
      Object.defineProperties(response, {
        redirected: { value: true },
        url: { value: 'https://redirect.example.test/' + privateText },
      });
    return response;
  });
  const url =
    'https://audit.example.test/' + privateText + '?code=' + privateText;
  const result = await ctx.net.fetch(url, {
    method: 'POST',
    headers: { 'X-Private': privateText },
    body: privateText,
  });
  assert.equal(await result.text(), privateText);
  assert.equal((await ctx.net.fetch(url)).status, 503);
  await assert.rejects(ctx.net.fetch(url, { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  await assert.rejects(
    ctx.net.fetch('https://user:' + privateText + '@audit.example.test/'),
    { code: 'invalid' }
  );
  await assert.rejects(
    ctx.net.connect('wss://outside.example.test/' + privateText, {
      signal: AbortSignal.abort(),
    })
  );
  ctx.ui.openExternal(url);
  assert.deepEqual(opened, [url]);
  assert.throws(
    () =>
      ctx.ui.openExternal(
        'wss://user:' +
          privateText +
          '@external.example.test:8443/' +
          privateText
      ),
    { code: 'invalid' }
  );
  host.grants.set(entry, ['net'], false);
  assert.throws(() => ctx.net.fetch(url), { code: 'permission_denied' });
  assert.equal(count, 2);
  const rows = await items();
  const calls = rows.filter(row => row.kind === 'fetch');
  assert.deepEqual(
    calls.map(x => x.status),
    ['refused', 'failed', 'cancelled', 'failed', 'finished']
  );
  assert.deepEqual(calls.at(-1).hosts, [
    'audit.example.test',
    'redirect.example.test',
  ]);
  const external = rows.filter(row => row.kind === 'external');
  assert.deepEqual(
    external.map(row => [row.status, row.hosts]),
    [
      ['failed', ['external.example.test:8443']],
      ['finished', ['audit.example.test']],
    ]
  );
  assert.deepEqual(rows.find(row => row.kind === 'socket').hosts, [
    'outside.example.test',
  ]);
  const text = JSON.stringify(await raw());
  assert(!text.includes(privateText));
  assert(!text.includes('user:'));
  assert(!text.includes('https:'));
});

function review({ host, entry }, proposal, answer, options = {}) {
  const session = {
    signal: new AbortController().signal,
    workspace: {
      id: privateText,
      docCollection: { meta: { name: privateText } },
    },
    validate() {},
    core: { people: { me: () => undefined } },
  };
  return confirmedChange(
    { host, entry },
    session,
    async () => answer,
    async () => ({
      proposal,
      authorize: async () => {},
      commit: async () => ({ status: 'done', message: privateText }),
      ...options,
    })
  );
}

test('review approval is distinct from a later refusal, dispatch failure or cancellation', async t => {
  const s = await setup(t);
  const proposal = {
    kind: 'membership',
    action: 'invite',
    email: privateText + '@example.test',
    origin: 'https://members.example.test:8443/' + privateText,
    recipient: { name: privateText, id: privateText },
  };
  assert.equal(await review(s, proposal, false), 'cancelled');
  await assert.rejects(
    review(s, proposal, true, {
      authorize: async () => {
        throw new PluginError('permission_denied', privateText);
      },
    }),
    { code: 'permission_denied' }
  );
  await assert.rejects(
    review(s, proposal, true, {
      commit: async () => {
        throw new Error(privateText);
      },
    }),
    { message: privateText }
  );
  const answer = await review(s, proposal, true);
  assert.equal(answer.message, privateText);
  const rows = (await s.items()).filter(row => row.kind === 'review');
  assert.deepEqual(
    rows.map(row => [row.status, row.approved]),
    [
      ['finished', true],
      ['failed', true],
      ['refused', true],
      ['cancelled', undefined],
    ]
  );
  for (const row of rows) {
    assert.equal(row.action, 'membership');
    assert.equal(row.detail, 'invite');
    assert.deepEqual(row.hosts, ['members.example.test:8443']);
  }
  assert(!JSON.stringify(await s.raw()).includes(privateText));
});

test('reviewed command or document contents, excerpts, file names and chat text never enter audit storage', async t => {
  const s = await setup(t);
  for (const proposal of [
    { kind: 'ai-conversation', messages: [{ text: privateText }] },
    {
      kind: 'copy-selection',
      excerpt: privateText,
      links: ['https://private.example.test/' + privateText],
    },
    { kind: 'native-export', format: 'pdf', doc: { title: privateText } },
    {
      kind: 'system-shortcut',
      command: { id: privateText },
      after: privateText,
    },
    { kind: 'remember-directory', name: privateText },
    { kind: 'document-grant', action: 'revoke', name: privateText },
  ])
    assert.equal(await review(s, proposal, false), 'cancelled');
  const data = await s.raw();
  assert.equal(data.items.filter(item => item.kind === 'review').length, 6);
  assert(!JSON.stringify(data).includes(privateText));
  assert(!JSON.stringify(data).includes('private.example.test'));
});

test('failed workspace and desktop requests are attributed before dispatch and preserve the original failure', async t => {
  const s = await setup(t);
  await assert.rejects(s.ctx.workspaces.requestOpen(privateText), {
    code: 'missing_capability',
  });
  await assert.rejects(s.ctx.backups.requestImport(), {
    code: 'missing_capability',
  });
  const recent = (await s.items()).slice(0, 2);
  assert.deepEqual(
    recent.map(row => [row.kind, row.action, row.status]),
    [
      ['backup', 'import', 'refused'],
      ['workspace', 'open', 'refused'],
    ]
  );
  assert(!JSON.stringify(await s.raw()).includes(privateText));
});

test('racing clear requires the displayed revision, persists a tombstone and prevents in-flight completion resurrection', async t => {
  const s = await setup(t);
  const end = s.start();
  const prior = await s.history.read();
  const second = accessHistory(s.host, s.entry);
  let updates = 0;
  const off = second.onClear(() => updates++);
  t.after(off);
  s.start();
  assert.equal(await s.history.clear(prior.revision), false);
  assert.equal(updates, 0);
  const current = await second.read();
  assert.equal(await s.history.clear(current.revision), true);
  assert(updates > 0);
  end({ status: 'finished' });
  const final = await second.read();
  assert.notEqual(final.revision, current.revision);
  assert.deepEqual(final.items, []);
  assert.deepEqual((await s.raw()).items, []);
  assert.equal(await second.clear(current.revision), false);
  await assert.rejects(second.read(AbortSignal.abort()), {
    name: 'AbortError',
  });
});

test('history follows account and installation while refusing stale mutations', async t => {
  const s = await setup(t);
  const { host, entry, history } = s;
  const initialAccount = host.account;
  const complete = s.start();
  const before = await history.read();
  host.account = crypto.randomUUID();
  complete({ status: 'failed' });
  assert.equal(history.valid(), false);
  await assert.rejects(history.read());
  await assert.rejects(history.clear(before.revision));
  const other = accessHistory(host, entry);
  assert.deepEqual((await other.read()).items, []);
  s.start({ kind: 'fetch', status: 'cancelled' });
  assert.equal((await other.read()).items.length, 1);
  host.account = initialAccount;
  assert.deepEqual((await history.read()).items, before.items);
  host.storage.setItem('installation:' + id, crypto.randomUUID());
  complete({ status: 'finished' });
  await assert.rejects(history.clear(before.revision));
  await assert.rejects(accessHistory(host, entry).read());
  assert.deepEqual((await s.raw()).items, before.items);
});

test('retention expires stale activity, caps the history and reserves space for permissions', async t => {
  const s = await setup(t);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const old = await s.history.read();
  assert(old.items.length);
  clock.mock.mockImplementation(() => now + 31 * 24 * 60 * 60 * 1000);
  assert.deepEqual(await s.items(), []);
  assert.deepEqual((await s.raw()).items, []);
  clock.mock.mockImplementation(() => now);
  assert.deepEqual(await s.items(), []);
  s.host.grants.set(s.entry, ['storage'], true);
  for (let n = 0; n < 11; n++) {
    for (let i = 0; i < 10; i++) s.start();
    await s.items();
  }
  const current = await s.history.read();
  assert.equal(current.items.length, 100);
  assert.equal(current.items.at(-1).kind, 'permission');
  assert.equal(current.incomplete, false);
  assert.equal((await s.raw()).items.length, 100);
  assert(!current.items.some(row => row.kind === 'activation'));
});

test('a busy writer or an invalid restricted event reports incomplete storage and can recover after clearing', async t => {
  const s = await setup(t);
  await s.items();
  s.start({
    ...initial,
    hosts: ['bad.example.test/secret?key=' + privateText],
  });
  s.start({ ...initial, message: privateText });
  for (let i = 0; i < 80; i++) s.start();
  const data = await s.history.read();
  assert.equal(data.incomplete, true);
  assert(data.items.length <= 65);
  assert(!JSON.stringify(await s.raw()).includes(privateText));
  assert.equal(await s.history.clear(data.revision), true);
  assert.equal((await s.history.read()).incomplete, false);
});

test('errors writing audit history do not alter permission, network or consent outcomes', async t => {
  const s = await setup(t);
  const first = await s.history.read();
  const mocked = t.mock.method(indexedDB, 'open', () => {
    throw new Error('device storage unavailable');
  });
  s.host.grants.set(s.entry, ['storage'], true);
  assert(s.host.grants.has(s.entry, 'storage'));
  await assert.rejects(s.ctx.net.fetch('bad'), { code: 'invalid' });
  assert.equal(await review(s, { kind: 'copy-selection' }, false), 'cancelled');
  await assert.rejects(s.history.read());
  mocked.mock.restore();
  const after = await s.history.read();
  assert.equal(after.incomplete, true);
  assert.deepEqual(after.items, first.items);
});

test('malformed saved rows are never rendered or partially trusted', async t => {
  const s = await setup(t);
  const before = await s.history.read();
  const altered = {
    ...before.items[0],
    hosts: ['user:' + privateText + '@example.test'],
  };
  await transact(s.db, 'readwrite', store =>
    read(store.put({ revision: before.revision, items: [altered] }, key))
  );
  await assert.rejects(s.history.read());
});

test('installed extensions remain reviewable and erasable while disabled', async t => {
  const s = await setup(t);
  const started = await s.history.read();
  await s.host.disable(s.entry);
  assert(auditVisible(s.host, s.entry));
  const history = accessHistory(s.host, s.entry);
  assert.deepEqual((await history.read()).items, started.items);
  assert.equal(await history.clear(started.revision), true);
  assert.deepEqual((await history.read()).items, []);
});

test('authorization attempts record only the provider host, preserve the synchronous click and never inspect a callback', async t => {
  const blocked = new Error('Synthetic stop ' + privateText);
  let opened = 0;
  const s = await setup(t, {
    auth: {
      redirectUri: () => 'https://callback.example.test/' + privateText,
      callbacks: { drop() {}, wait: async () => undefined },
      open() {
        opened++;
        throw blocked;
      },
    },
  });
  const url =
    'https://provider.example.test:8443/' +
    privateText +
    '?scope=' +
    privateText;
  const attempt = s.ctx.auth.authorize({ url });
  assert.equal(opened, 1);
  await assert.rejects(attempt, err => err === blocked);
  await assert.rejects(
    s.ctx.auth.authorize({ url, signal: AbortSignal.abort() }),
    { name: 'AbortError' }
  );
  assert.equal(opened, 1);
  const rows = (await s.items()).filter(row => row.kind === 'signin');
  assert.deepEqual(
    rows.map(row => [row.status, row.hosts]),
    [
      ['cancelled', ['provider.example.test:8443']],
      ['failed', ['provider.example.test:8443']],
    ]
  );
  const raw = JSON.stringify(await s.raw());
  assert(!raw.includes(privateText));
  assert(!raw.includes('callback.example.test'));
});
