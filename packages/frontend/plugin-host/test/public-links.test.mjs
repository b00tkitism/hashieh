import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const capabilities = [
  'links.read',
  'links.publish',
  'links.copy',
  'workspace.write',
];
const title = 'نقشهٔ کار <b>Team</b>';

async function setup(t, answer = () => true, inventory = false) {
  const prompts = [];
  const space = await collaboration(t, {
    manifest: { capabilities },
    review: async change => {
      prompts.push(change);
      return answer(change);
    },
  });
  const { ctx, ws, engine, workspace, server } = space;
  const id = await ctx.docs.create(ws, { title });
  space.take();
  workspace.engine.usesWorkspaceState = inventory;
  const sync = [];
  engine.waitForSynced = async (target, signal, options) => {
    sync.push(target);
    signal.throwIfAborted();
    assert.equal(options.delivered, true);
  };
  let clock = 100;
  const commits = [];
  const state = {
    mode: null,
    generation: '4',
    revision: {
      updatedAt: 123,
      rootUpdatedAt: inventory ? null : 124,
      lifecycleUpdatedAt: null,
      trashedAt: null,
    },
    sharedTitle: inventory ? null : title,
  };
  server.links = (name, input, audience) => {
    const { action, docId, review } = input;
    switch (name) {
      case 'doc.public-link.get':
        return { ...audience, docId, mode: state.mode, secret: 'ignore' };
      case 'doc.public-links.list':
        return { ...audience, ...state.page };
      case 'doc.public-link.review':
        return {
          sharedTitle: state.sharedTitle,
          review: state.conflict
            ? null
            : {
                ...audience,
                docId,
                action,
                connectionId: 'connection',
                currentMode: state.mode,
                reviewedAt: clock++,
                revision: state.revision,
                permissionGeneration: state.generation,
                ...state.overrides,
              },
        };
      case 'doc.public-link.apply': {
        commits.push(review);
        if (state.commitConflict) return { stale: true };
        state.mode =
          review.action === 'revoke'
            ? null
            : review.action.endsWith('page')
              ? 0
              : 1;
        return {
          stale: false,
          accountId: 'alice',
          workspaceId: ws.id,
          docId: id,
          mode: state.mode,
        };
      }
    }
    throw new Error('Unexpected public link request');
  };
  return {
    ...space,
    api: ctx.publicLinks,
    id,
    state,
    sync,
    prompts,
    commits,
    publish: opts => ctx.publicLinks.requestPublish(ws, id, 'page', opts),
  };
}

test('link permissions are independent, revocable and cloud only', async t => {
  for (const granted of [[], ['links.read'], ['links.publish', 'links.copy']]) {
    const { ctx, ws, calls } = await collaboration(t, {
      manifest: { capabilities: granted },
    });
    if (!granted.includes('links.read'))
      await assert.rejects(ctx.publicLinks.list(ws), {
        code: 'missing_capability',
      });
    for (const run of [
      () => ctx.publicLinks.requestPublish(ws, 'note', 'page'),
      () => ctx.publicLinks.requestChangeMode(ws, 'note', 'edgeless'),
      () => ctx.publicLinks.requestRevoke(ws, 'note'),
      () => ctx.publicLinks.requestCopy(ws, 'note'),
    ])
      await assert.rejects(run(), { code: 'missing_capability' });
    assert.equal(calls.length, 0);
  }
  const { ctx, ws, host } = await collaboration(t, {
    cloud: false,
    manifest: { capabilities },
  });
  assert.equal(ctx.env.supports('public-links'), true);
  const permissions = host.grants.list(host.entries.get(plugin));
  for (const capability of capabilities.slice(0, 3))
    assert(
      permissions.some(item => item.permission === capability && item.allowed)
    );
  await assert.rejects(ctx.publicLinks.get(ws, 'note'), {
    code: 'unavailable',
  });
  await assert.rejects(ctx.publicLinks.requestPublish(ws, 'note', 'page'), {
    code: 'unavailable',
  });
});

test('public link reads are bounded, scoped and return only documented fields', async t => {
  const { api, ws, id, calls, state, server } = await setup(t);
  assert.deepEqual(await api.get(ws, id), { published: false });
  state.mode = 1;
  assert.deepEqual(await api.get(ws, id), {
    published: true,
    mode: 'edgeless',
  });
  state.page = {
    items: [{ docId: id, mode: 1, title: 'secret' }],
    nextAfter: id,
    total: 449,
  };
  assert.deepEqual(await api.list(ws, { limit: 1 }), {
    items: [{ id, mode: 'edgeless' }],
    nextAfter: id,
  });
  state.page = { items: [] };
  assert.deepEqual(await api.list(ws, { after: id }), { items: [] });
  assert.deepEqual(calls.at(-1).input, {
    workspaceId: ws.id,
    after: id,
    limit: 25,
  });
  for (const options of [
    { limit: 51 },
    { limit: 0 },
    { limit: 1.2 },
    { after: '' },
    { after: ws.id },
    { after: 0 },
  ])
    await assert.rejects(api.list(ws, options), { code: 'invalid' });
  for (const key of ['', 42, ws.id, '..', 'x/y', 'bad?fragment', 'x\u202e'])
    await assert.rejects(api.get(ws, key), { code: 'invalid' });
  for (const page of [
    { items: [{ docId: id, mode: 3 }] },
    { items: [{ docId: id, mode: 0 }], nextAfter: 'other' },
    {
      items: [
        { docId: id, mode: 0 },
        { docId: id, mode: 1 },
      ],
    },
    { items: [{ docId: ws.id, mode: 0 }] },
    { items: [], nextAfter: 'hidden' },
  ]) {
    state.page = page;
    await assert.rejects(api.list(ws), { code: 'unavailable' });
  }
  state.mode = 2;
  await assert.rejects(api.get(ws, id), { code: 'unavailable' });
  server.actor = 'other';
  await assert.rejects(api.get(ws, id), { code: 'permission_denied' });
  await assert.rejects(api.list(ws), { code: 'permission_denied' });
});

test('publish, change mode and revoke each require a new decision and a delivery barrier', async t => {
  for (const inventory of [false, true]) {
    const { api, ws, id, sync, prompts, commits, publish } = await setup(
      t,
      () => prompts.length !== 1,
      inventory
    );
    assert.equal(await publish(), 'cancelled');
    assert.equal(commits.length, 0);
    assert.equal(await publish(), 'published');
    assert.equal(commits[0].reviewedAt, 101);
    assert.deepEqual(
      sync,
      Array.from({ length: 3 }, () => (inventory ? [id] : [id, ws.id])).flat()
    );
    assert.equal(prompts[1].doc.id, id);
    assert.equal(prompts[1].doc.title, title);
    assert.equal(prompts[1].account.id, 'alice');
    assert.equal(
      prompts[1].url,
      'https://sharing.example.test/workspace/' + ws.id + '/' + id
    );
    assert.deepEqual(await api.get(ws, id), { published: true, mode: 'page' });
    assert.equal(await api.requestChangeMode(ws, id, 'edgeless'), 'changed');
    assert.equal(prompts[2].current, 'page');
    assert.equal(prompts[2].mode, 'edgeless');
    assert.equal(await api.requestRevoke(ws, id), 'revoked');
    assert.equal(prompts[3].current, 'edgeless');
    assert.deepEqual(await api.get(ws, id), { published: false });
    assert.deepEqual(
      commits.map(change => change.action),
      ['publish_page', 'change_edgeless', 'revoke']
    );
  }
});

test('authority, publication and note changes invalidate outstanding approvals', async t => {
  for (const [cause, code] of [
    ['account', 'closed'],
    ['revoke', 'permission_denied'],
    ['rename', 'stale'],
    ['shared', 'stale'],
    ['mode', 'stale'],
    ['generation', 'stale'],
    ['connection', 'stale'],
    ['body', 'stale'],
    ['barrier', 'offline'],
    ['other', 'permission_denied'],
    ['url', 'stale'],
    ['mismatch', 'unavailable'],
    ['commit', 'stale'],
  ]) {
    const { state, id, host, server, workspace, engine, publish, commits } =
      await setup(t, () => {
        switch (cause) {
          case 'account':
            server.account$.next({ id: 'another' });
            break;
          case 'revoke':
            host.grants.set(host.entries.get(plugin), ['links.publish'], false);
            break;
          case 'rename':
            workspace.docCollection.meta.setDocMeta(id, { title: 'changed' });
            break;
          case 'shared':
            state.sharedTitle = 'changed';
            break;
          case 'mode':
            state.mode = 1;
            break;
          case 'connection':
            state.overrides = { connectionId: 'new' };
            break;
          case 'generation':
            state.generation = '6';
            break;
          case 'body':
            state.revision.updatedAt++;
            break;
          case 'barrier':
            engine.waitForSynced = async () => {
              throw new Error('offline secret');
            };
            break;
          case 'other':
            server.actor = 'another';
            break;
          case 'url':
            server.baseUrl = 'https://other.invalid';
            break;
          case 'mismatch':
            state.overrides = { docId: 'other' };
            break;
          case 'commit':
            state.commitConflict = true;
            break;
        }
        return true;
      });
    await assert.rejects(publish(), { code }, cause);
    assert.equal(commits.length, cause === 'commit' ? 1 : 0, cause);
  }
});

test('one failed delivery ends the other wait without offering to publish', async t => {
  const { engine, id, publish, commits, prompts, calls } = await setup(t);
  const signals = [];
  engine.waitForSynced = async (target, signal) => {
    signals.push(signal);
    if (target === id) throw new Error('offline');
    await new Promise(resolve =>
      signal.addEventListener('abort', resolve, { once: true })
    );
  };
  await assert.rejects(publish(), { code: 'offline' });
  assert.equal(signals.length, 2);
  assert(signals.every(signal => signal.aborted));
  assert.equal(prompts.length, 0);
  assert.equal(commits.length, 0);
  assert(!calls.some(({ name }) => name === 'doc.public-link.review'));
});

test('invalid inputs, stale states and incomplete answers never open a dialog', async t => {
  const { api, ws, id, state, server, prompts, publish } = await setup(t);
  await assert.rejects(api.requestPublish(ws, id, 'other'), {
    code: 'invalid',
  });
  await assert.rejects(api.requestChangeMode(ws, id, 0), { code: 'invalid' });
  await assert.rejects(api.requestRevoke(ws, id), { code: 'stale' });
  await assert.rejects(api.requestCopy(ws, id), { code: 'stale' });
  state.mode = 1;
  await assert.rejects(publish(), { code: 'stale' });
  await assert.rejects(api.requestChangeMode(ws, id, 'edgeless'), {
    code: 'stale',
  });
  state.mode = null;
  for (const overrides of [
    { revision: null },
    { action: 'copy' },
    { permissionGeneration: '' },
    { reviewedAt: 0 },
    { currentMode: 17 },
  ]) {
    state.overrides = overrides;
    await assert.rejects(publish(), { code: 'unavailable' });
  }
  state.overrides = {};
  server.baseUrl = 'https://user:password@other.invalid/';
  await assert.rejects(publish(), { code: 'unavailable' });
  assert.equal(prompts.length, 0);
});

test('copy is a fresh host decision, never a public link returned to the caller', async t => {
  const writes = [];
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => writes.push(text) },
    configurable: true,
  });
  t.after(() =>
    original
      ? Object.defineProperty(navigator, 'clipboard', original)
      : delete navigator.clipboard
  );
  const { api, ws, id, state, prompts, commits } = await setup(t, () => {
    if (prompts.length === 2) state.generation = '7';
    return prompts.length > 1;
  });
  state.mode = 0;
  assert.equal(await api.requestCopy(ws, id), 'cancelled');
  await assert.rejects(api.requestCopy(ws, id), { code: 'stale' });
  assert.deepEqual(writes, []);
  assert.equal(await api.requestCopy(ws, id), 'copied');
  assert.deepEqual(writes, [
    'https://sharing.example.test/workspace/' + ws.id + '/' + id,
  ]);
  assert.equal(commits.length, 0);
});

test('a review in the wrong sync mode cannot authorize a different note list', async t => {
  for (const inventory of [false, true]) {
    const { state, prompts, publish } = await setup(t, () => false, inventory);
    state.revision.rootUpdatedAt = inventory ? 222 : null;
    state.sharedTitle = inventory ? title : null;
    await assert.rejects(publish(), { code: 'stale' });
    assert.deepEqual(prompts, []);
  }
});

test('only revocation can be requested for a published note in Trash', async t => {
  const { ctx, ws, api, id, state, prompts } = await setup(t);
  await ctx.docs.trash(ws, id);
  state.mode = 1;
  state.revision.trashedAt = ctx.docs.meta(ws, [id])[0].trashedAt;
  await assert.rejects(api.requestCopy(ws, id), { code: 'stale' });
  await assert.rejects(api.requestChangeMode(ws, id, 'page'), {
    code: 'stale',
  });
  assert.equal(await api.requestRevoke(ws, id), 'revoked');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].doc.trashedAt, state.revision.trashedAt);
});

test('reserved clipboard data is unavailable until after rechecking permissions, including a rejected gesture', async t => {
  const written = [];
  const old = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const item = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
  let throwInConstructor = false;
  Object.defineProperty(globalThis, 'ClipboardItem', {
    value: class {
      constructor(payload) {
        if (throwInConstructor)
          throw new DOMException('No clipboard', 'NotAllowedError');
        this.payload = payload;
      }
    },
    configurable: true,
  });
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      async write([item]) {
        written.push(await (await item.payload['text/plain']).text());
      },
    },
    configurable: true,
  });
  t.after(() => {
    if (old) Object.defineProperty(navigator, 'clipboard', old);
    else delete navigator.clipboard;
    if (item) Object.defineProperty(globalThis, 'ClipboardItem', item);
    else delete globalThis.ClipboardItem;
  });
  const { api, ws, id, state, prompts } = await setup(t, () => {
    if (prompts.length === 1) state.generation = '9';
    return true;
  });
  state.mode = 1;
  const copy = () => api.requestCopy(ws, id);
  await assert.rejects(copy(), { code: 'stale' });
  throwInConstructor = true;
  await assert.rejects(copy(), { code: 'unavailable' });
  await new Promise(setImmediate);
  assert.deepEqual(written, []);
  throwInConstructor = false;
  assert.equal(await copy(), 'copied');
  assert.deepEqual(written, [
    'https://sharing.example.test/workspace/' + ws.id + '/' + id,
  ]);
});
