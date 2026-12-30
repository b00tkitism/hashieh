import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BehaviorSubject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'appearance.read',
  manage = 'appearance.manage';
const larger = { setting: 'fontSize', value: 20 };
const defaults = {
  fontSize: 16,
  fontFamily: 'Sans',
  fullWidthLayout: false,
  displayAddIconOption: true,
  displayDocInfo: true,
  displayBiDirectionalLink: true,
  edgelessDefaultTheme: 'specified',
  codeBlockLineNumbers: true,
};
async function setup(
  t,
  {
    cloud = false,
    account = cloud,
    capabilities = [read, manage],
    review = async () => true,
    stored = {},
  } = {}
) {
  const values = new BehaviorSubject(stored);
  const prompts = [];
  const writes = [];
  const synced = [];
  const doc = {
    localState: () => ({ loaded: true, updating: false }),
    async waitForDocLoaded(id, signal) {
      signal.throwIfAborted();
      assert.equal(id, 'editorSetting');
    },
    async waitForSynced(id, signal, options) {
      signal.throwIfAborted();
      assert.equal(id, 'editorSetting');
      synced.push(options);
    },
    docState$: () =>
      new BehaviorSubject({ loaded: true, synced: true, updating: false }),
  };
  const db = {
    props: { userId: 'alice' },
    editorSetting: {
      props: { storageDocId: 'editorSetting' },
      docFrontend: doc,
    },
  };
  const device = { account$: new app.LiveData(null) };
  const provider = {
    storage: { server: device, db: null },
    watchAll: () => values,
    get: key => values.value[key],
    set(key, value) {
      writes.push([key, value]);
      values.next({ ...values.value, [key]: value });
    },
  };
  const space = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities },
    settingsProvider: provider,
    review: async change => {
      prompts.push(change);
      return review(change);
    },
  });
  const { ctx, ws, scope, server } = space;
  if (account) provider.storage = { server, db };
  return {
    ...space,
    provider,
    values,
    writes,
    prompts,
    doc,
    synced,
    editor: scope.get(app.EditorSettingService).editorSetting,
    get: options => ctx.appearance.preferences(ws, options),
    request: (state, patch, options) =>
      ctx.appearance.requestPreference(ws, state, patch, options),
  };
}
test('device settings use the native editor with no notes grant, and expose only display options', async t => {
  const { ctx, ws, get, request, editor, values, prompts, writes } =
    await setup(t);
  assert(ctx.env.supports('editor-preferences'));
  const original = await get();
  assert.deepEqual(original, {
    ...defaults,
    scope: 'device',
    version: original.version,
  });
  assert(original.version);
  await assert.rejects(ctx.appearance.get(ws, 'example'), {
    code: 'missing_capability',
  });
  const changed = await request(original, larger);
  assert.notEqual(changed.version, original.version);
  assert.deepEqual(changed, {
    ...original,
    fontSize: 20,
    version: changed.version,
  });
  assert.deepEqual(await get(), changed);
  assert.equal(editor.get('fontSize'), 20);
  assert.deepEqual(values.value, { fontSize: '20' });
  assert.deepEqual(writes, [['fontSize', '20']]);
  assert.equal(prompts[0].kind, 'editor-preference');
  assert.equal(prompts[0].scope, 'device');
  assert.equal(prompts[0].setting, 'fontSize');
  assert.equal(prompts[0].before, 16);
  assert.equal(prompts[0].after, 20);
  assert.equal(prompts[0].profile, null);
  assert.equal(prompts[0].workspace.id, ws.id);
  await assert.rejects(request(original, larger), { code: 'stale' });
  assert.equal(prompts.length, 1);
  assert.deepEqual(await request(changed, larger), changed);
  assert.equal(prompts.length, 2);
  assert.equal(writes.length, 1);
});

test('each supported field keeps its type, preserves unrelated native choices and never exposes a custom font name', async t => {
  const privateFont = 'Private business font';
  const stored = {
    fontFamily: '"Custom"',
    customFontFamily: JSON.stringify(privateFont),
    newDocDefaultMode: '"ask"',
  };
  const { editor, get, request, values, prompts } = await setup(t, { stored });
  let state = await get();
  assert.equal(state.fontFamily, 'Custom');
  assert(!JSON.stringify(state).includes(privateFont));
  for (const [setting, value] of Object.entries({
    fontFamily: 'Mono',
    fontSize: 12,
    fullWidthLayout: true,
    displayAddIconOption: false,
    displayDocInfo: false,
    displayBiDirectionalLink: false,
    codeBlockLineNumbers: false,
    edgelessDefaultTheme: 'auto',
  })) {
    state = await request(state, { setting, value });
    assert.equal(state[setting], value);
    assert.equal(editor.get(setting), value);
    assert.equal(values.value[setting], JSON.stringify(value));
  }
  assert.equal(values.value.customFontFamily, stored.customFontFamily);
  assert.equal(editor.get('newDocDefaultMode'), 'ask');
  for (const { profile, before, after } of prompts)
    assert(!JSON.stringify([profile, before, after]).includes(privateFont));
  for (const patch of [
    {},
    { settings: {} },
    { setting: 'fontFamily', value: 'Custom' },
    { setting: 'fontSize', value: 12.5 },
    { setting: 'fontSize', value: 25 },
    { setting: 'fontSize', value: 11 },
    { setting: 'fontSize', value: '12' },
    { setting: 'customFontFamily', value: 'CSS' },
    { setting: 'newDocDefaultMode', value: 'page' },
    { setting: 'displayDocInfo', value: 'true' },
    { setting: 'edgelessDefaultTheme', value: 'system' },
    { ...larger, fullWidthLayout: false },
  ])
    await assert.rejects(request(state, patch), { code: 'invalid' });
  assert.equal(prompts.length, 8);
  assert.deepEqual(await get(), state);
});

test('shared editing, viewing preferences and asking for changes are separate rights', async t => {
  for (const capabilities of [
    ['notes.read', 'workspace.write'],
    [manage],
    [read],
  ]) {
    const { get, request, prompts, writes } = await setup(t, { capabilities });
    if (!capabilities.includes(read))
      await assert.rejects(get(), { code: 'missing_capability' });
    else assert.equal((await get()).fontSize, 16);
    await assert.rejects(request({ version: 'unknown' }, larger), {
      code: 'missing_capability',
    });
    assert.deepEqual([prompts, writes], [[], []]);
  }
});

test('declining, approval replay, modified arguments and a native edit during review cannot change the approved target', async t => {
  let approve = false;
  let edit = false;
  const proposal = { ...larger };
  const { request, get, prompts, writes, values, editor } = await setup(t, {
    review: async change => {
      proposal.value = 24;
      change.after = 22;
      if (edit) {
        for (const value of [14, 20]) editor.set('fontSize', value);
      }
      return approve;
    },
  });
  const first = await get();
  assert.equal(await request(first, larger), 'cancelled');
  assert.deepEqual(writes, []);
  approve = true;
  proposal.value = 20;
  const next = await request(first, proposal);
  assert.equal(next.fontSize, 20);
  assert.deepEqual(writes, [['fontSize', '20']]);
  assert.equal(prompts.length, 2);
  edit = true;
  await assert.rejects(request(next, { setting: 'fontSize', value: 18 }), {
    code: 'stale',
  });
  assert.equal(values.value.fontSize, '20');
  assert.equal(prompts.length, 3);
  assert.notEqual((await get()).version, next.version);
});

test('a read-only member can change personal settings through the current account and wait for sync', async t => {
  const { get, request, prompts, synced, server, ctx, ws, editor } =
    await setup(t, { cloud: true });
  server.access.role = 'Collaborator';
  server.access.permissions.Workspace_Properties_Update = false;
  const before = await get();
  assert.equal(before.scope, 'account');
  const next = await request(before, {
    setting: 'fullWidthLayout',
    value: true,
  });
  assert.equal(next.fullWidthLayout, true);
  assert.equal(editor.get('fullWidthLayout'), true);
  assert(synced.length >= 3);
  assert(synced.every(value => value.delivered === true));
  assert.deepEqual(prompts[0].profile, { id: 'alice', name: 'Alice' });
  assert.equal(prompts[0].scope, 'account');
  await assert.rejects(
    ctx.appearance.update(
      ws,
      { id: 'doc', version: 'a' },
      { pageWidth: 'fullWidth' }
    ),
    { code: 'missing_capability' }
  );
  server.access.permissions.Workspace_Sync = false;
  await assert.rejects(get(), { code: 'permission_denied' });
  await assert.rejects(request(next, larger), { code: 'permission_denied' });
});

test('do not cross accounts or servers, read a missing profile or accept unsynced or removed settings', async t => {
  const { provider, server, get, request, doc, prompts } = await setup(t, {
    cloud: true,
  });
  const initial = await get();
  const original = provider.storage;
  for (const target of [
    { ...original, server: { ...server } },
    { ...original, db: { ...original.db, props: { userId: 'bob' } } },
    { ...original, db: null },
    undefined,
  ]) {
    provider.storage = target;
    await assert.rejects(get(), err =>
      ['permission_denied', 'unavailable'].includes(err.code)
    );
    await assert.rejects(request(initial, larger), err =>
      ['permission_denied', 'unavailable'].includes(err.code)
    );
  }
  provider.storage = original;
  const flags = { synced: false, loaded: true };
  doc.docState$ = () => new BehaviorSubject(flags);
  await assert.rejects(get(), { code: 'busy' });
  Object.assign(flags, { synced: true, syncRemoved: true });
  await assert.rejects(get(), { code: 'permission_denied' });
  assert.deepEqual(prompts, []);
});

test('permission loss, cancellation or identity changes during review stop the save', async t => {
  for (const reason of [
    'account',
    'profile',
    'permission',
    'grant',
    'abort',
    'offline',
  ]) {
    const controller = new AbortController();
    const { get, request, host, writes, provider, server } = await setup(t, {
      cloud: true,
      review: async () => {
        if (reason === 'account') {
          server.account$.next({ id: 'bob' });
          server.account$.next({ id: 'alice' });
        }
        if (reason === 'profile')
          provider.storage.db = { ...provider.storage.db };
        if (reason === 'permission')
          server.access.permissions.Workspace_Sync = false;
        if (reason === 'grant')
          host.grants.set(host.entries.get(plugin), [manage], false);
        if (reason === 'abort') controller.abort();
        if (reason === 'offline')
          server.before = () => {
            throw new Error('injected loss');
          };
        return true;
      },
    });
    const result = request(await get(), larger, { signal: controller.signal });
    await assert.rejects(
      result,
      e =>
        reason === 'abort'
          ? e.name === 'AbortError'
          : [
              'permission_denied',
              'closed',
              'stale',
              'offline',
              'unavailable',
            ].includes(e.code),
      reason
    );
    assert.deepEqual(writes, []);
  }
});

test('account settings stay private after sync access ends during the final workspace check', async t => {
  for (const mode of ['read', 'write']) {
    const status = new BehaviorSubject({
      loaded: true,
      synced: true,
      updating: false,
    });
    const revoke = () => status.next({ ...status.value, syncRemoved: true });
    const { get, doc, request, server, writes } = await setup(t, {
      cloud: true,
      review: async () => {
        server.before = revoke;
        return true;
      },
    });
    doc.docState$ = () => status;
    const before = await get();
    if (mode === 'read') {
      let requests = 0;
      server.before = () => {
        if (++requests === 2) revoke();
      };
      await assert.rejects(get(), { code: 'permission_denied' });
    } else {
      await assert.rejects(request(before, larger), {
        code: 'permission_denied',
      });
    }
    assert.deepEqual(writes, []);
    assert(!status.observed);
  }
});

test('device writes use the revision actually reviewed, await storage and reject a stale window or broken channel', async t => {
  for (const cause of ['ok', 'stale', 'failure', 'changed']) {
    let rev = 5;
    let saves = 0;
    const { get, request, provider, values, writes } = await setup(t, {
      review: async () => {
        if (cause === 'changed') rev += 1;
        return true;
      },
    });
    provider.storage.device = {
      async refresh() {
        return rev;
      },
      async set(key, value, expected) {
        assert.equal(expected, 5);
        assert.equal(key, 'fontSize');
        assert.equal(value, '20');
        saves++;
        if (cause === 'failure') throw new Error('injected IPC failure');
        if (cause === 'stale') return false;
        rev++;
        values.next({ ...values.value, [key]: value });
        return true;
      },
    };
    const state = await get();
    const result = request(state, larger);
    if (cause === 'ok') assert.equal((await result).fontSize, 20);
    else
      await assert.rejects(result, {
        code: cause === 'failure' ? 'unavailable' : 'stale',
      });
    assert.deepEqual(writes, []);
    assert.equal(saves, cause === 'changed' ? 0 : 1);
    if (cause !== 'ok') assert.deepEqual(values.value, {});
  }
});

test('the backing account changing away and back with a local workspace closes a pending device approval', async t => {
  const { provider, request, get, writes } = await setup(t, {
    review: async () => {
      provider.storage.server.account$.next({ id: 'another' });
      provider.storage.server.account$.next(null);
      return true;
    },
  });
  await assert.rejects(request(await get(), larger), { code: 'closed' });
  assert.deepEqual(writes, []);
});

test('unavailable storage and failed device saves never report a successful change', async t => {
  for (const mode of ['throws', 'ignored']) {
    const { provider, get, request } = await setup(t);
    const before = await get();
    provider.set = () => {
      if (mode === 'throws') throw new Error('private storage message');
    };
    await assert.rejects(
      request(before, larger),
      e => e.code === 'unavailable' && !e.message.includes('private')
    );
    assert.deepEqual(await get(), before);
  }
});
