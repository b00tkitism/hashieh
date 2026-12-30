import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { fixture, id, page as createPage } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';
import { i18n } from './ui-fixture.mjs';
import { until } from './until.mjs';

class AuthService {}
class DefaultServerService {}
class WorkspaceServerService {}
const AccountChanged = Symbol('AccountChanged');
const cloud = {
  AccountChanged,
  AuthService,
  DefaultServerService,
  WorkspaceServerService,
};

function value(initial) {
  const listeners = new Set();
  return {
    value: initial,
    listeners,
    set(next) {
      this.value = next;
      const snapshot = Array.from(listeners);
      for (const listener of snapshot) listener(next);
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(this.value);
      return { unsubscribe: () => listeners.delete(listener) };
    },
  };
}

function createServer(user = null) {
  const account = value(user);
  const changes = new Set();
  account.subscribe(next => changes.forEach(change => change(next)));
  const session = { account$: account };
  return {
    signIn: next => account.set(next),
    account,
    scope: {
      get: key => {
        assert.equal(key, AuthService);
        return { session };
      },
      eventBus: {
        on(event, listener) {
          assert.equal(event, AccountChanged);
          changes.add(listener);
          return () => changes.delete(listener);
        },
      },
    },
  };
}

/** A client whose localStorage outlives each page. IndexedDB is shared. */
function createClient(platform, { user = null, session } = {}) {
  const saved = new Map();
  const localStorage = {
    get length() {
      return saved.size;
    },
    key: index => [...saved.keys()][index] ?? null,
    getItem: key => saved.get(key) ?? null,
    setItem: (key, text) => saved.set(key, String(text)),
    removeItem: key => saved.delete(key),
  };
  const client = {
    saved,
    localStorage,
    server: createServer(user),
    session,
    lookups: 0,
  };
  const workspace = (key, flavour, server) => ({
    id: key,
    flavour,
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    scope: {
      get(service) {
        if (service === DefaultServerService) {
          return { server: client.server };
        }
        assert.equal(service, WorkspaceServerService);
        const server$ = value(server);
        return { server, server$ };
      },
    },
  });
  client.cloud = (key = 'notes', server = client.server) =>
    workspace(key, 'cloud', server);
  client.local = (key = 'offline') => workspace(key, 'local', null);
  // Each call is a new page load.
  client.open = async (first, openPolicy) => {
    const globals = {
      localStorage,
      setTimeout: (run, ms) =>
        ms === 250 ? queueMicrotask(run) : setTimeout(run, ms),
      fetch: async () => {
        client.lookups++;
        return client.session();
      },
    };
    const [{ Host }, { accountStorage }, { connectAccounts }, shared] =
      await Promise.all(
        ['host', 'startup', 'accounts', 'shared-data'].map(name =>
          loadModule(`../src/${name}.ts`, globals)
        )
      );
    const web = platform === 'web';
    const storage = accountStorage();
    if (!web) {
      shared.rememberSharedDevice();
    }
    const host = new Host({
      version: '0.27.5',
      platform,
      page: createPage(),
      modules: {},
      storage,
      dataStorage: web ? undefined : accountStorage(),
      ai: {
        availability: async () => ({ available: true }),
        async *stream(_input, scope, abort) {
          client.scope = scope;
          yield { type: 'text', text: 'Answer' };
          if (client.hold) {
            await new Promise((_, reject) =>
              abort.addEventListener('abort', () => reject(abort.reason))
            );
          }
          yield { type: 'complete' };
        },
      },
    });
    if (web) {
      host.account = client.account;
      storage.setAccount(client.account);
    }
    const page = {
      host,
      shared,
      reloads: 0,
      offered: [],
      open: next => host.binding.set(next, 'doc'),
      close: () => {
        page.accounts.dispose();
        host.binding.set();
        for (const entry of host.entries.values()) entry.lifetime.dispose();
      },
    };
    await host.load([
      {
        ...fixture(
          id,
          {
            platforms: [platform],
            capabilities: ['ai.generate', 'ai.tools', 'storage'],
            contributes: { settings: { $ref: './settings.json' } },
          },
          { activate: ctx => ctx }
        ),
        schema: {
          type: 'object',
          properties: { theme: { type: 'string', default: 'plain' } },
        },
      },
    ]);
    if (openPolicy) host.useWorkspacePolicy(openPolicy);
    page.accounts = connectAccounts(host, {
      cloud,
      framework: { get: () => ({ server: client.server }) },
      reload: () => page.reloads++,
      onDataAccount: (account, flavour) =>
        page.offered.push([account.id, flavour]),
    });
    page.ready = page.accounts.ready.then(async ready => {
      if (ready) {
        await host.start();
        page.ctx = await host.activate(id);
      }
      return ready;
    });
    if (first) {
      page.open(first);
      await page.ready;
    }
    return page;
  };
  return client;
}

const alice = { id: 'alice', label: 'Alice' };
const bob = { id: 'bob', label: 'Bob' };
const request = { prompt: 'Draft', context: [] };
const schema = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
};

test('Y07 losing storage access cannot prevent account teardown on logout', async () => {
  const client = createClient('desktop', { user: alice });
  const page = await client.open(client.cloud());
  const keys = page.host.storage.keys;
  page.host.storage.keys = () => {
    throw new Error('Storage permission lost');
  };
  try {
    page.host.binding.displayedWorkspace.scope
      .get(WorkspaceServerService)
      .server.signIn(null);
    assert.equal(page.reloads, 1);
  } finally {
    page.host.storage.keys = keys;
    page.close();
  }
});

for (const platform of ['desktop', 'android', 'ios']) {
  test(`${platform}: AI and chat tools work for a signed-in user and stop at sign-out`, async () => {
    const client = createClient(platform, { user: alice });
    const page = await client.open(client.cloud());
    const { ctx, host } = page;
    assert.equal(host.account, undefined);
    assert.deepEqual(await ctx.ai.availability(), { available: true });
    assert.equal(await ctx.ai.generate(request), 'Answer');
    assert.equal(client.scope.account, 'alice');
    ctx.ai.registerTool({
      id: 'read',
      description: 'Read',
      kind: 'read',
      inputSchema: schema,
      outputSchema: schema,
      run: () => ({}),
    });
    const { getPluginAI, setPluginAIHost } = await loadModule(
      '../src/ai-bridge.ts'
    );
    setPluginAIHost(host);
    const bridge = getPluginAI();
    const identity = {
      account: bridge.accountId(),
      workspaceId: 'notes',
      docId: 'doc',
      sessionId: 'session',
      clientId: 'client',
      editorStateId: 'editor',
    };
    const [tool] = bridge.list(identity);
    assert.equal(tool.id, `${id}:read`);
    const invocation = {
      ...identity,
      requestId: 'one',
      signal: new AbortController().signal,
      current: () => true,
    };
    assert.deepEqual(
      await bridge.invoke(invocation, tool.id, tool.revision, {}),
      {}
    );
    client.hold = true;
    const stream = ctx.ai.stream(request);
    await stream.next();
    const pending = assert.rejects(stream.next(), { code: 'stale_context' });
    client.server.signIn(null);
    await pending;
    assert.equal(bridge.accountId(), undefined);
    assert.deepEqual(bridge.list(identity), []);
    assert.deepEqual(await ctx.ai.availability(), {
      available: false,
      reason: 'unavailable',
    });
    assert.equal(page.reloads, 1);
    page.close();
    assert.equal(client.server.account.listeners.size, 1);
  });
}

test('a policy refresh keeps watching a native workspace account during sign-out', async t => {
  const client = createClient('desktop', { user: alice });
  const workspace = client.cloud();
  const target = { accountId: alice.id, workspaceId: workspace.id };
  const page = await client.open(workspace, async () => ({
    target,
    serverKey: 'https://test.invalid',
    same: () => true,
    watchAccount: () => () => {},
    subscribe(_modern, { ready }) {
      ready();
      return () => {};
    },
    access: async () => ({
      ...target,
      access: { permissions: { Workspace_Read: true, Workspace_Sync: true } },
    }),
  }));
  t.after(page.close);
  const { host } = page;
  assert.equal(host.binding.workspace, workspace);
  host.binding.policy.refresh();
  assert.equal(host.binding.workspace, undefined);
  assert.equal(host.binding.displayedWorkspace, workspace);
  assert.equal(host.aiAccount, alice.id);
  client.server.signIn(null);
  assert.equal(page.reloads, 1);
});

test('AI follows the account of each workspace server', async () => {
  const client = createClient('desktop');
  const selfhosted = createServer(bob);
  const page = await client.open(client.local());
  assert.deepEqual(await page.ctx.ai.availability(), {
    available: false,
    reason: 'unavailable',
  });
  // A local workspace uses the default server, as the AI adapter does.
  client.server.signIn(alice);
  await page.ctx.ai.generate(request);
  assert.equal(client.scope.account, 'alice');
  page.open(client.cloud('team', selfhosted));
  await page.ctx.ai.generate(request);
  assert.equal(client.scope.account, 'bob');
  assert.equal(page.reloads, 0);
  page.close();
});

test('native plugins start with the first workspace, never with another scope', async () => {
  const client = createClient('desktop', { user: alice });
  const page = await client.open();
  await assert.rejects(page.host.activate(id), /not started/);
  page.open(client.cloud());
  assert.equal(await page.ready, true);
  assert.equal(page.host.dataAccount, 'alice');
  page.close();
  const abandoned = await client.open();
  abandoned.close();
  assert.equal(await abandoned.ready, false);
});

async function write(ctx, text) {
  ctx.storage.device.set('draft', text);
  ctx.settings.set('theme', text);
  const drafts = await ctx.storage.local.open('drafts');
  await drafts.commit([{ key: 'one', value: text }]);
}

async function readAll(ctx) {
  const drafts = await ctx.storage.local.open('drafts');
  return [
    ctx.storage.device.get('draft'),
    ctx.settings.get('theme'),
    (await drafts.get('one'))?.value,
  ];
}

const nothing = [undefined, 'plain', undefined];

for (const platform of ['desktop', 'android', 'ios']) {
  test(`${platform}: each account and local workspaces keep their own plugin data`, async () => {
    const client = createClient(platform, { user: alice });
    const key = `notes-${platform}`;
    const offline = `offline-${platform}`;
    let page = await client.open(client.cloud(key));
    await write(page.ctx, 'alice');
    client.server.signIn(bob);
    assert.equal(page.reloads, 1);
    page.close();
    page = await client.open(client.cloud(key));
    assert.deepEqual(await readAll(page.ctx), nothing);
    await write(page.ctx, 'bob');
    page.close();
    page = await client.open(client.local(offline));
    assert.deepEqual(await readAll(page.ctx), nothing);
    await write(page.ctx, 'device');
    page.close();
    client.server.signIn(null);
    page = await client.open(client.cloud(key));
    assert.deepEqual(await readAll(page.ctx), nothing);
    page.close();
    client.server.signIn(alice);
    page = await client.open(client.cloud(key));
    assert.deepEqual(await readAll(page.ctx), ['alice', 'alice', 'alice']);
    // Signing in elsewhere never touches a local workspace.
    page.open(client.local(offline));
    assert.deepEqual(await readAll(page.ctx), ['device', 'device', 'device']);
    client.server.signIn(bob);
    assert.equal(page.reloads, 0);
    page.close();
    // The approval belongs to the device, so removal clears every account.
    page = await client.open(client.local(offline));
    await page.host.removeCatalogPlugin(id);
    page.close();
    for (const workspace of [client.cloud(key), client.local(offline)]) {
      page = await client.open(workspace);
      assert.deepEqual(await readAll(page.ctx), nothing);
      page.close();
    }
  });
}

test('Z19 an account switch cancels an open preference edit even at an identical value', async () => {
  const client = createClient('desktop', { user: alice });
  const page = await client.open(client.cloud('themes'));
  const draft = page.ctx.settings.edit('theme');
  assert.equal(draft.value, 'plain');
  page.open(client.local('themes-local'));
  assert.throws(() => draft.set('dark'), { code: 'stale' });
  page.ctx.settings.edit('theme').set('light');
  page.open(client.cloud('themes'));
  assert.throws(() => draft.reset(), { code: 'stale' });
  assert.equal(page.ctx.settings.get('theme'), 'plain');
  page.open(client.local('themes-local'));
  assert.equal(page.ctx.settings.get('theme'), 'light');
  page.close();
});

test('changing to a workspace of another account reports the values that differ', async () => {
  const client = createClient('desktop', { user: alice });
  const page = await client.open(client.cloud('events'));
  page.ctx.storage.device.set('same', 1);
  page.ctx.storage.device.set('draft', 'alice');
  page.ctx.settings.set('theme', 'dark');
  page.open(client.local('events-local'));
  page.ctx.storage.device.set('same', 1);
  const seen = [];
  page.ctx.storage.device.onDidChange(keys => seen.push(keys));
  page.ctx.settings.onDidChange('theme', theme => seen.push(theme));
  page.open(client.cloud('events'));
  assert.deepEqual(seen, ['dark', ['draft']]);
  assert.equal(page.ctx.storage.device.get('draft'), 'alice');
  page.close();
});

test('web confirms the session once more before plugins activate', async () => {
  const client = createClient('web', { user: alice });
  client.account = 'alice';
  const answers = {
    same: () => Response.json({ user: { id: 'alice' } }),
    other: () => Response.json({ user: { id: 'bob' } }),
    none: () => Response.json({}),
    broken: () => new Response(null, { status: 503 }),
  };
  for (const [answer, cached, ready, reloads, errors] of [
    ['same', alice, true, 0, 0],
    // The profile cache can be empty right after the first login.
    ['same', null, true, 0, 0],
    ['other', alice, false, 1, 0],
    ['none', alice, false, 1, 0],
    ['broken', alice, true, 0, 0],
    ['broken', bob, false, 0, 1],
  ]) {
    client.server = createServer(cached);
    client.session = answers[answer];
    const page = await client.open();
    page.open(client.cloud());
    assert.equal(await page.ready, ready, answer);
    assert.equal(page.reloads, reloads);
    assert.equal(page.host.errors.length, errors);
    assert.equal(page.host.dataAccount, page.host.account);
    page.close();
  }
  client.server = createServer(alice);
  client.session = answers.same;
  const page = await client.open(client.cloud());
  assert.deepEqual(await page.ctx.ai.availability(), { available: true });
  client.server.signIn(bob);
  assert.equal(page.reloads, 1);
  assert.equal(page.host.account, 'bob');
  page.close();
});

// What a native client wrote before accounts were separated.
async function shareData(client, workspaces, extra = {}) {
  client.saved.set(
    `extensions:local:plugin:${id}:device`,
    JSON.stringify({
      settings: { theme: 'old' },
      'data:draft': 'old',
      ...extra,
    })
  );
  const { localStorageAPI } = await loadModule('../src/local.ts');
  const binding = { session: new AbortController().signal };
  for (const workspace of workspaces) {
    const local = localStorageAPI(
      () => 'local',
      id,
      { ...binding, require: () => ({ id: workspace }) },
      () => {},
      new AbortController().signal,
      () => {}
    );
    const drafts = await local.open('drafts', { version: 2, history: 1 });
    await drafts.commit([{ key: 'one', value: 'first' }]);
    await drafts.commit([
      { key: 'one', value: 'old' },
      { key: 'scene', value: new Uint8Array([1, 2, 3]).buffer },
    ]);
  }
}

const openDrafts = ctx =>
  ctx.storage.local.open('drafts', { version: 2, history: 1 });

test('older shared data stays hidden until one account claims it, and then only that one has it', async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['claim', 'claim-other', 'claim-local']);
  let page = await client.open(client.cloud('claim'));
  assert.deepEqual(page.offered, [['alice', 'cloud']]);
  assert.equal(page.ctx.settings.get('theme'), 'plain');
  assert.deepEqual(await (await openDrafts(page.ctx)).keys(), []);
  const { findSharedData, moveSharedData } = page.shared;
  const found = await findSharedData('alice', ['claim', 'empty']);
  assert.deepEqual(found.device, [id]);
  assert.deepEqual([...found.records], [[id, ['claim']]]);
  assert.equal(await moveSharedData(found), 0);
  // Repeating it, for example from another window, changes nothing.
  assert.equal(await moveSharedData(found), 0);
  page.close();
  page = await client.open(client.cloud('claim'));
  assert.equal(page.ctx.settings.get('theme'), 'old');
  assert.equal(page.ctx.storage.device.get('draft'), 'old');
  const drafts = await openDrafts(page.ctx);
  assert.equal((await drafts.get('one')).value, 'old');
  assert.equal((await drafts.history('one'))[0].value, 'first');
  assert.deepEqual(
    [...new Uint8Array((await drafts.get('scene')).value)],
    [1, 2, 3]
  );
  assert.equal(await page.shared.findSharedData('alice', ['claim']), undefined);
  assert.equal(await page.shared.findSharedData('bob', ['claim']), undefined);
  assert.deepEqual(
    [...(await page.shared.findSharedData('bob', ['claim-other'])).records],
    [[id, ['claim-other']]]
  );
  // Local workspaces own the old scope and still have everything.
  page.open(client.local('claim-local'));
  assert.equal(page.ctx.settings.get('theme'), 'old');
  assert.equal((await (await openDrafts(page.ctx)).get('one')).value, 'old');
  page.close();
});

test('claiming older data never replaces what the account already has', async () => {
  const client = createClient('android', { user: alice });
  await shareData(client, ['merge', 'version'], { 'data:extra': 1 });
  let page = await client.open(client.cloud('merge'));
  page.ctx.settings.set('theme', 'new');
  page.ctx.storage.device.set('draft', 'new');
  await (await openDrafts(page.ctx)).commit([{ key: 'one', value: 'new' }]);
  // An empty collection in a newer format is nothing the account has.
  page.open(client.cloud('version'));
  await page.ctx.storage.local.open('drafts', { version: 3 });
  const { findSharedData, moveSharedData } = page.shared;
  const found = await findSharedData('alice', ['merge', 'version']);
  // Two device values and one record.
  assert.equal(await moveSharedData(found), 3);
  page.close();
  page = await client.open(client.cloud('merge'));
  assert.equal(page.ctx.settings.get('theme'), 'new');
  assert.equal(page.ctx.storage.device.get('draft'), 'new');
  assert.equal(page.ctx.storage.device.get('extra'), 1);
  const drafts = await openDrafts(page.ctx);
  assert.equal((await drafts.get('one')).value, 'new');
  assert.equal((await drafts.get('scene')).value.byteLength, 3);
  // What stayed behind is intact.
  assert.deepEqual(
    [
      ...(await page.shared.findSharedData('alice', ['merge', 'version']))
        .records,
    ],
    [[id, ['merge']]]
  );
  page.close();
});

test('older device values that an account did not take stay available to it alone', async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, [], { 'data:extra': 1, 'data:same': 'same' });
  let page = await client.open(client.local('conflict-local'));
  // The set-aside copy is now the only place that holds the older values.
  page.ctx.storage.device.set('draft', 'device');
  page.ctx.settings.set('theme', 'device');
  page.open(client.cloud('conflict'));
  page.ctx.storage.device.set('draft', 'alice');
  page.ctx.storage.device.set('same', 'same');
  page.ctx.settings.set('theme', 'alice');
  const { findSharedData, moveSharedData } = page.shared;
  assert.equal(await moveSharedData(await findSharedData('alice', [])), 2);
  // Trying again neither replaces nor loses anything.
  assert.equal(await moveSharedData(await findSharedData('alice', [])), 2);
  page.close();
  client.server.signIn(bob);
  page = await client.open(client.cloud('conflict'));
  assert.equal(await page.shared.findSharedData('bob', []), undefined);
  // Bob's dialog was already open in another window when Alice decided.
  const stale = { account: 'bob', device: [id], records: new Map() };
  assert.equal(await page.shared.moveSharedData(stale), 0);
  assert.deepEqual(page.ctx.storage.device.entries(), {});
  assert.equal(page.ctx.settings.get('theme'), 'plain');
  page.close();
  client.server.signIn(alice);
  page = await client.open(client.cloud('conflict'));
  assert.deepEqual(page.ctx.storage.device.entries(), {
    draft: 'alice',
    extra: 1,
    same: 'same',
  });
  assert.equal(page.ctx.settings.get('theme'), 'alice');
  // She can still take a value once she no longer has her own.
  page.ctx.storage.device.delete('draft');
  const rest = await page.shared.findSharedData('alice', []);
  assert.deepEqual(rest.device, [id]);
  assert.equal(await page.shared.moveSharedData(rest), 1);
  assert.deepEqual(page.ctx.storage.device.entries(), {
    draft: 'old',
    extra: 1,
    same: 'same',
  });
  page.close();
});

test('older records that an account did not take stay available to it alone', async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['reserved', 'unclaimed']);
  client.saved.clear();
  let page = await client.open(client.cloud('reserved'));
  const drafts = await openDrafts(page.ctx);
  await drafts.commit([{ key: 'one', value: 'alice' }]);
  const { findSharedData, moveSharedData } = page.shared;
  const both = ['reserved', 'unclaimed'];
  const stale = await findSharedData('bob', both);
  assert.deepEqual([...stale.records], [[id, both]]);
  const found = await findSharedData('alice', ['reserved']);
  assert.equal(await moveSharedData(found), 1);
  assert.deepEqual(
    [...(await findSharedData('bob', both)).records],
    [[id, ['unclaimed']]]
  );
  // Bob's dialog was already open in another window. He gets only the rest.
  assert.equal(await moveSharedData(stale), 0);
  assert.equal(await findSharedData('bob', both), undefined);
  page.close();
  client.server.signIn(bob);
  page = await client.open(client.cloud('reserved'));
  assert.deepEqual(await (await openDrafts(page.ctx)).keys(), []);
  page.open(client.cloud('unclaimed'));
  assert.equal((await (await openDrafts(page.ctx)).get('one')).value, 'old');
  page.close();
  client.server.signIn(alice);
  page = await client.open(client.cloud('reserved'));
  await (await openDrafts(page.ctx)).commit([{ key: 'one', delete: true }]);
  const rest = await findSharedData('alice', ['reserved']);
  assert.equal(await moveSharedData(rest), 0);
  assert.equal((await (await openDrafts(page.ctx)).get('one')).value, 'old');
  assert.equal(await findSharedData('alice', ['reserved']), undefined);
  page.close();
});

test('older records in another format reach the account through the plugin migration', async t => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['newer', 'older']);
  let page = await client.open(client.cloud('newer'));
  const open = (version, migrate) =>
    page.ctx.storage.local.open('drafts', { version, history: 1, migrate });
  const upgrade = (key, value, from) =>
    typeof value === 'string' ? `${value} v${from} to v3` : value;
  // The new release opened the account's collection before the user answered.
  const own = await open(3, upgrade);
  await own.commit([{ key: 'own', value: 'mine' }]);
  // Here the account still uses an older release.
  page.open(client.cloud('older'));
  await open(1);
  const { findSharedData, moveSharedData } = page.shared;
  const found = await findSharedData('alice', ['newer', 'older']);
  assert.equal(await moveSharedData(found), 0);
  assert.equal(await moveSharedData(found), 0);
  const left = await findSharedData('alice', ['newer', 'older']);
  assert.equal(left, undefined);
  page.close();

  page = await client.open(client.cloud('newer'));
  // Records that wait are invisible, and harmless to a plugin without migrate.
  assert.deepEqual(await (await open(3)).keys(), ['own']);
  const warn = t.mock.method(console, 'warn', () => {});
  let drafts = await open(3, () => {
    throw new Error('Unsupported');
  });
  assert.equal(warn.mock.callCount(), 2);
  assert.deepEqual(await drafts.keys(), ['own']);
  drafts = await open(3, upgrade);
  assert.deepEqual(await drafts.keys(), ['one', 'own', 'scene']);
  assert.equal((await drafts.get('one')).value, 'old v2 to v3');
  assert.equal((await drafts.get('own')).value, 'mine');
  assert.equal((await drafts.get('scene')).value.byteLength, 3);
  // They are converted once, so a deleted one does not return.
  await drafts.commit([{ key: 'one', delete: true }]);
  assert.deepEqual(await (await open(3, upgrade)).keys(), ['own', 'scene']);

  page.open(client.cloud('older'));
  assert.deepEqual(await (await open(1)).keys(), []);
  drafts = await open(2, value => value);
  assert.equal((await drafts.get('one')).value, 'old');
  assert.equal((await drafts.history('one'))[0].value, 'first');
  page.close();
});

test('a deleted key does not come back from an older record that waits', async t => {
  t.mock.method(console, 'warn', () => {});
  const client = createClient('desktop', { user: alice });
  const names = ['written', 'unseen', 'failing'];
  await shareData(client, names);
  const page = await client.open(client.cloud(names[0]));
  const open = migrate =>
    page.ctx.storage.local.open('drafts', { version: 3, migrate });
  const fail = () => {
    throw new Error('Unsupported');
  };
  const remove = { key: 'one', delete: true };
  for (const name of names) {
    page.open(client.cloud(name));
    // A handle from before the move, or of a release that cannot convert.
    const early = await open(name === 'failing' ? fail : undefined);
    const { findSharedData, moveSharedData } = page.shared;
    const found = await findSharedData('alice', [name]);
    assert.equal(await moveSharedData(found), 0);
    if (name !== 'unseen') {
      await early.commit([{ key: 'one', value: 'mine' }]);
      const drafts = await open((_key, value) => value);
      assert.equal((await drafts.get('one')).value, 'mine');
    }
    // A deletion that fails removes nothing.
    await assert.rejects(early.commit([{ ...remove, expected: 'other' }]), {
      code: 'conflict',
    });
    await early.commit([remove]);
    const drafts = await open((_key, value) => value);
    // Records of other keys still arrive.
    assert.deepEqual(await drafts.keys(), ['scene'], name);
    // The key works like any other from now on.
    await drafts.commit([{ key: 'one', value: 'again' }]);
    assert.equal((await (await open()).get('one')).value, 'again');
  }
  page.close();
});

test('an older record that waits never replaces a newer one after a rollback', async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['rolled-back']);
  // Another release always starts with a new page.
  let page;
  const open = async (version, migrate) => {
    page?.close();
    page = await client.open(client.cloud('rolled-back'));
    return page.ctx.storage.local.open('drafts', { version, migrate });
  };
  const upgrade = (_key, value) => value;
  await (await open(2)).commit([{ key: 'own', value: 'mine' }]);
  const newer = await open(3, upgrade);
  const { findSharedData, moveSharedData } = page.shared;
  const found = await findSharedData('alice', ['rolled-back']);
  await moveSharedData(found);
  await newer.commit([{ key: 'one', value: 'newer' }]);
  // The older release sees neither the newer record nor one in its place.
  const older = await open(2);
  assert.deepEqual(await older.keys(), ['own', 'scene']);
  const again = await open(3, upgrade);
  assert.equal((await again.get('one')).value, 'newer');
  assert.deepEqual(await again.keys(), ['one', 'own', 'scene']);
  page.close();
});

/** Opens a collection as another release of the plugin, on a new page. */
function releases(client, workspace) {
  const result = {
    page: undefined,
    async open(version, migrate, history) {
      result.page?.close();
      result.page = await client.open(client.cloud(workspace));
      return result.page.ctx.storage.local.open('drafts', {
        version,
        migrate,
        history,
      });
    },
    async claim() {
      const { findSharedData, moveSharedData } = result.page.shared;
      const found = await findSharedData('alice', [workspace]);
      return found && moveSharedData(found);
    },
  };
  return result;
}

const convertText = (_key, value, from) =>
  typeof value === 'string' ? `${value} from v${from}` : value;

for (const current of [2, 1]) {
  test(`claiming older data in version ${current} keeps newer records that a rollback set aside`, async () => {
    const client = createClient('desktop', { user: alice });
    const workspace = `parked-${current}`;
    await shareData(client, [workspace]);
    const release = releases(client, workspace);
    await (await release.open(current)).commit([{ key: 'own', value: 'mine' }]);
    await (
      await release.open(3, (_key, value) => value)
    ).commit([{ key: 'one', value: 'newer' }]);
    const older = await release.open(current);
    assert.equal(await release.claim(), 1);
    assert.equal(await older.get('one'), undefined);
    const again = await release.open(3, (_key, value) => value);
    assert.equal((await again.get('one')).value, 'newer');
    assert.deepEqual(await again.keys(), ['one', 'own', 'scene']);
    // The older record is still there, not lost.
    await again.commit([{ key: 'one', delete: true }]);
    assert.equal(await release.claim(), 0);
    const last = await release.open(3, convertText);
    assert.equal((await last.get('one')).value, 'old from v2');
    release.page.close();
  });
}

test('converting a local workspace keeps newer records that a rollback set aside', async () => {
  const client = createClient('desktop', { user: alice });
  const release = releases(client, 'converted');
  await (await release.open(2)).commit([{ key: 'own', value: 'mine' }]);
  const upgrade = (_key, value) => value;
  await (
    await release.open(3, upgrade)
  ).commit([{ key: 'one', value: 'newer' }]);
  await release.open(2);
  release.page.open(client.local('to-convert'));
  const local = await release.page.ctx.storage.local.open('drafts', {
    version: 2,
  });
  await local.commit([
    { key: 'one', value: 'local' },
    { key: 'two', value: 'local' },
  ]);
  const { copyWorkspaceData } = await loadModule('../src/local-scope.ts');
  await copyWorkspaceData('to-convert', 'converted', 'alice');
  const drafts = await release.open(3, upgrade);
  assert.equal((await drafts.get('one')).value, 'newer');
  assert.equal((await drafts.get('two')).value, 'local');
  release.page.close();
});

test('a rollback also restores the originals of claimed records', async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['restored']);
  const release = releases(client, 'restored');
  await (
    await release.open(2, undefined, 1)
  ).commit([{ key: 'own', value: 'mine' }]);
  await release.open(3, convertText);
  assert.equal(await release.claim(), 0);
  const newer = await release.open(3, () => 'garbage');
  assert.equal((await newer.get('one')).value, 'garbage');
  // As for the account's own records, values of the old format are no history.
  assert.deepEqual(await newer.history('one'), []);
  let older = await release.open(2);
  assert.deepEqual(await older.keys(), ['one', 'own', 'scene']);
  assert.equal((await older.get('one')).value, 'old');
  assert.equal((await older.get('own')).value, 'mine');
  assert.equal((await older.get('scene')).value.byteLength, 3);
  // Only what the older release changes is converted again.
  await older.commit([{ key: 'one', value: 'edited' }]);
  const fixed = await release.open(3, convertText);
  assert.equal((await fixed.get('one')).value, 'edited from v2');
  assert.equal((await fixed.get('scene')).value, 'garbage');
  older = await release.open(2);
  assert.equal((await older.get('one')).value, 'edited');
  assert.equal((await older.get('scene')).value.byteLength, 3);
  release.page.close();
});

test("a rollback never puts a claimed original in place of the account's own", async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['own-original']);
  const release = releases(client, 'own-original');
  await (await release.open(2)).commit([{ key: 'one', value: 'mine' }]);
  const newer = await release.open(3, convertText);
  await newer.commit([{ key: 'one', delete: true }]);
  assert.equal(await release.claim(), 0);
  const claimed = await release.open(3, convertText);
  assert.equal((await claimed.get('one')).value, 'old from v2');
  assert.equal((await (await release.open(2)).get('one')).value, 'mine');
  const again = await release.open(3, convertText);
  assert.equal((await again.get('one')).value, 'old from v2');
  release.page.close();
});

test('a rollback converts claimed records that are older than its release', async t => {
  const client = createClient('desktop', { user: alice });
  const warn = t.mock.method(console, 'warn', () => {});
  const fail = () => {
    throw new Error('Unsupported');
  };
  for (const [name, migrate, expected] of [
    ['oldest', convertText, 'old from v2'],
    ['oldest-without', undefined, undefined],
    ['oldest-failing', fail, undefined],
  ]) {
    await shareData(client, [name]);
    const release = releases(client, name);
    await (await release.open(3)).commit([{ key: 'own', value: 'mine' }]);
    await release.open(4, (_key, value) => value);
    assert.equal(await release.claim(), 0);
    const newer = await release.open(4, convertText);
    await newer.commit([{ key: 'one', value: 'newer' }]);
    const older = await release.open(3, migrate);
    assert.equal((await older.get('one'))?.value, expected);
    assert.equal((await older.get('own')).value, 'mine');
    const again = await release.open(4, convertText);
    assert.equal((await again.get('one')).value, 'newer');
    assert.deepEqual(await again.keys(), ['one', 'own', 'scene']);
    release.page.close();
  }
  assert.equal(warn.mock.callCount(), 2);
});

test('a failed move keeps the original and can be repeated', async t => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['failed']);
  const page = await client.open(client.cloud('failed'));
  const { findSharedData, moveSharedData } = page.shared;
  const found = await findSharedData('alice', ['failed']);
  const { put } = IDBObjectStore.prototype;
  const mock = t.mock.method(
    IDBObjectStore.prototype,
    'put',
    function (...args) {
      if (Array.isArray(args[1]) && args[1][2] === 'scene') {
        throw new DOMException('Full', 'QuotaExceededError');
      }
      return put.apply(this, args);
    }
  );
  await assert.rejects(moveSharedData(found), { name: 'QuotaExceededError' });
  mock.mock.restore();
  assert.deepEqual(await (await openDrafts(page.ctx)).keys(), []);
  assert.equal(await moveSharedData(found), 0);
  assert.deepEqual(await (await openDrafts(page.ctx)).keys(), ['one', 'scene']);
  page.close();
});

test('data written after the separation is never offered to another account', async () => {
  const client = createClient('desktop', { user: alice });
  let page = await client.open(client.local('fresh'));
  await write(page.ctx, 'device');
  page.close();
  page = await client.open(client.cloud('fresh-cloud'));
  assert.equal(
    await page.shared.findSharedData('alice', ['fresh-cloud']),
    undefined
  );
  page.shared.keepSharedDataSeparate('alice');
  assert.equal(page.shared.hasKeptSeparate('alice'), true);
  assert.equal(page.shared.hasKeptSeparate('bob'), false);
  page.close();
});

test('a plugin installed again after the separation has no older data', async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, []);
  let page = await client.open(client.local('again'));
  await page.host.removeCatalogPlugin(id);
  page.close();
  page = await client.open(client.local('again'));
  page.ctx.storage.device.set('draft', 'written after separation');
  page.close();
  page = await client.open(client.cloud('again-cloud'));
  assert.equal(await page.shared.findSharedData('alice', []), undefined);
  page.close();
});

test('an account gets older device data without what local workspaces wrote since', async () => {
  const client = createClient('desktop', { user: alice });
  await shareData(client, []);
  let page = await client.open(client.local('since'));
  page.ctx.storage.device.set('draft', 'device');
  page.ctx.storage.device.set('later', 'device');
  page.close();
  page = await client.open(client.cloud('since-cloud'));
  const found = await page.shared.findSharedData('alice', []);
  assert.equal(await page.shared.moveSharedData(found), 0);
  assert.deepEqual(page.ctx.storage.device.entries(), { draft: 'old' });
  assert.equal(await page.shared.findSharedData('bob', []), undefined);
  page.open(client.local('since'));
  assert.deepEqual(page.ctx.storage.device.entries(), {
    draft: 'device',
    later: 'device',
  });
  page.close();
});

test('older device data is set aside later if storage is full at first', async t => {
  t.mock.method(console, 'warn', () => {});
  const client = createClient('desktop', { user: alice });
  await shareData(client, []);
  const { setItem } = client.localStorage;
  client.localStorage.setItem = (key, text) => {
    if (text.length > 20) throw new DOMException('Full', 'QuotaExceededError');
    setItem(key, text);
  };
  let page = await client.open(client.cloud('full'));
  assert.equal(await page.shared.findSharedData('alice', []), undefined);
  page.close();
  client.localStorage.setItem = setItem;
  page = await client.open(client.cloud('full'));
  const found = await page.shared.findSharedData('alice', []);
  assert.deepEqual(found.device, [id]);
  await page.shared.moveSharedData(found);
  assert.equal(page.ctx.storage.device.get('draft'), 'old');
  page.close();
});

/** Each call is a new page load. */
const loadReview = (window, client) =>
  loadModule(
    '../src/shared-data-review.ts',
    {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      localStorage: client.localStorage,
    },
    { '@affine/i18n': i18n }
  );

test('what one account confirmed as its own is not offered to the next', async t => {
  const window = new Window();
  t.after(() => window.close());
  const client = createClient('desktop', { user: alice });
  await shareData(client, []);
  let page = await client.open(client.cloud('confirmed'));
  page.ctx.storage.device.set('draft', 'alice');
  let review = await loadReview(window, client);
  const dialog = () => window.document.querySelector('dialog');
  await review.offerSharedData(page.host, alice, [], () => {});
  assert.match(dialog().textContent, /Other accounts can no longer choose it/);
  [...dialog().querySelectorAll('button')]
    .find(button => button.textContent === 'Use for this account')
    .click();
  await until(() => /stayed separate/.test(dialog().textContent));
  assert.match(dialog().textContent, /1 saved values stayed separate/);
  dialog().remove();
  page.close();
  client.server.signIn(bob);
  page = await client.open(client.cloud('confirmed'));
  review = await loadReview(window, client);
  await review.offerSharedData(page.host, bob, [], () => {});
  // Printing an element would never end.
  assert.ok(!dialog(), 'Bob was asked');
  assert.equal(page.host.reviewSharedData, undefined);
  page.close();
  client.server.signIn(alice);
  page = await client.open(client.cloud('confirmed'));
  await review.offerSharedData(page.host, alice, [], () => {});
  assert.equal(typeof page.host.reviewSharedData, 'function');
  page.close();
});

test('the user decides whose older data it is, once', async t => {
  const window = new Window();
  t.after(() => window.close());
  const client = createClient('desktop', { user: alice });
  await shareData(client, ['dialog']);
  const page = await client.open(client.cloud('dialog'));
  const load = () => loadReview(window, client);
  let review = await load();
  let reloads = 0;
  const offer = (account, workspaces = ['dialog']) =>
    review.offerSharedData(page.host, account, workspaces, () => reloads++);
  const dialogs = () => [...window.document.querySelectorAll('dialog')];
  const click = label =>
    [...dialogs()[0].querySelectorAll('button')]
      .find(button => button.textContent === label)
      .click();
  // The user has moved on to another account's workspace.
  await offer(bob);
  assert.equal(dialogs().length, 0);
  await offer({ ...alice, email: 'alice@example.test' });
  assert.match(dialogs()[0].textContent, /Alice \(alice@example\.test\)/);
  assert.match(dialogs()[0].textContent, new RegExp(id));
  click('Close');
  assert.equal(dialogs().length, 0);
  // Opening more workspaces does not ask again, but Settings still offers it.
  await offer(alice, ['another']);
  await offer(alice);
  assert.equal(dialogs().length, 0);
  page.host.reviewSharedData();
  click('Close');
  // Closing decides nothing, so the next start asks again.
  review = await load();
  await offer(alice);
  click('Keep separate');
  assert.equal(dialogs().length, 0);
  review = await load();
  await offer(alice);
  assert.equal(dialogs().length, 0);
  assert.equal(page.ctx.storage.device.get('draft'), undefined);
  // Settings still offers it.
  page.host.reviewSharedData();
  click('Use for this account');
  await until(() => reloads);
  assert.equal(reloads, 1);
  assert.equal(page.ctx.storage.device.get('draft'), 'old');
  await offer(alice);
  assert.equal(page.host.reviewSharedData, undefined);
  page.close();
});
