import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const write = 'workspace.write';
const setup = async (
  t,
  { cloud = false, capabilities = [read, write], ...rest } = {}
) => {
  const space = await collaboration(t, {
    // Share the transaction and transfer registries with the app services.
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: { capabilities },
    ...rest,
  });
  const { ctx, ws, server } = space;
  server.access.permissions.Workspace_CreateDoc = true;
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.toSorted(),
    hasMore: false,
  });
  return {
    ...space,
    make: (title = 'طرح', extra = {}) =>
      ctx.docs.create(ws, {
        title,
        template: true,
        blocks: [{ flavour: 'affine:paragraph', text: 'روز بخیر' }],
        ...extra,
      }),
    ids: () => ctx.docs.list(ws),
    apply: (id, options) => ctx.templates.apply(ws, id, options),
  };
};

test('a note from a template uses the native title, tags, properties and remapped block data', async t => {
  const { ctx, ws, make, apply, ids, take, engine } = await setup(t);
  const hooks = app.modules['@blocksuite/affine/store'].transferHooks.snapshots;
  const snapshot = app.snapshotMiddleware();
  hooks.add(snapshot);
  t.after(() => hooks.delete(snapshot));
  assert(ctx.env.supports('template-application'));
  const tag = await ctx.tags.create(ws, { name: 'Not inherited' });
  const field = await ctx.properties.create(ws, {
    name: 'Size',
    type: 'number',
    key: 'size',
  });
  const source = await make('Team plan', {
    tags: [tag],
    favorite: true,
    properties: { [field]: 7 },
    mode: 'edgeless',
    journal: '2026-05-04',
  });
  const original = await ctx.docs.get(ws, source);
  const line = original.blocks().find(block => block.text === 'روز بخیر');
  assert(line);
  original.transact(() =>
    original.records(line.id).set('example', { value: 'ثبت' })
  );
  await engine.waitForUpdated(source);
  const prior = ctx.docs.meta(ws, [source])[0];
  take();
  const first = await apply(source);
  const events = take().filter(({ docId }) => docId === first);
  assert(events.length && events.every(({ source }) => source === 'plugin'));
  const second = await apply(source);
  assert.equal(new Set([first, second, source]).size, 3);
  assert.equal(ids().length, 3);
  for (const id of [first, second]) {
    const [meta] = ctx.docs.meta(ws, [id]);
    assert.equal(meta.title, '');
    assert.equal(meta.favorite, false);
    assert.deepEqual(meta.tags, []);
    assert.equal(meta.mode, 'edgeless');
    assert.equal(meta.template, false);
    assert.equal(meta.journal, undefined);
    assert.equal(meta.properties[field], 7);
    const copy = await ctx.docs.get(ws, id);
    const block = copy.blocks().find(b => b.text === 'روز بخیر');
    assert(block);
    assert.notEqual(block.id, line.id);
    if (id === first) {
      const transfers = events
        .flatMap(event => event.transfers ?? [])
        .filter(info => info.from === line.id);
      assert.deepEqual(transfers, [
        { from: line.id, to: block.id, fromDoc: source, reason: 'duplicate' },
      ]);
    }
    assert.deepEqual(copy.records(block.id).get('example'), { value: 'ثبت' });
    copy.dispose();
  }
  assert.deepEqual(ctx.docs.meta(ws, [source])[0], prior);
  original.dispose();
});

test('a different account applying a template never impersonates its original author or updater', async t => {
  const { ctx, ws, host, workspace, make, apply, scope } = await setup(t, {
    cloud: true,
  });
  const source = await make();
  const native = host.binding.documents(workspace);
  native.setProperties(source, { createdBy: 'bob', updatedBy: 'eve' });
  const copy = await apply(source);
  const also = await scope.get(app.DocsService).duplicateFromTemplate(source);
  for (const id of [copy, also]) {
    const [meta] = ctx.docs.meta(ws, [id]);
    assert.notEqual(meta.createdBy, 'bob');
    assert.notEqual(meta.updatedBy, 'eve');
  }
  assert.equal(native.properties(source).createdBy, 'bob');
  assert.equal(native.properties(source).updatedBy, 'eve');
});

test('missing, mislabelled, trashed and incomplete templates never leave a blank note', async t => {
  const { ws, ctx, make, apply, workspace, ids, host } = await setup(t);
  const note = await make('Plain', { template: false });
  await assert.rejects(apply(note), { code: 'invalid' });
  await assert.rejects(apply('missing'), { code: 'not_found' });
  await assert.rejects(apply(ws.id), { code: 'invalid' });
  await assert.rejects(apply(note, { title: 'silently rename' }), {
    code: 'invalid',
  });
  const trash = await make();
  await ctx.docs.trash(ws, trash);
  await assert.rejects(apply(trash), { code: 'not_found' });
  workspace.docCollection.meta.addDocMeta({
    id: 'remote',
    title: 'Remote',
    tags: [],
    createDate: 1,
  });
  host.binding
    .documents(workspace)
    .setProperties('remote', { isTemplate: true });
  await assert.rejects(apply('remote'), { code: 'not_downloaded' });
  assert.deepEqual(ids().sort(), [note, 'remote'].sort());
});

test('applying requires both grants and current cloud access to the template and note creation', async t => {
  for (const capabilities of [[read], [write]]) {
    const space = await setup(t, { capabilities });
    await assert.rejects(space.apply('not-a-template'), {
      code: 'missing_capability',
    });
  }
  const { server, make, apply, ids, host } = await setup(t, { cloud: true });
  const source = await make();
  const normal = server.catalog;
  server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
  await assert.rejects(apply(source), { code: 'permission_denied' });
  server.catalog = normal;
  server.access.permissions.Workspace_CreateDoc = false;
  await assert.rejects(apply(source), { code: 'permission_denied' });
  server.access.permissions.Workspace_CreateDoc = true;
  host.binding.permission = (_, action, id, fresh) => {
    assert.equal(fresh, 'fresh');
    if (action === 'Doc_Read') assert.equal(id, source);
    return action !== 'Workspace_CreateDoc';
  };
  await assert.rejects(apply(source), { code: 'permission_denied' });
  assert.deepEqual(ids(), [source]);
  host.binding.permission = async () => true;
  const created = await apply(source);
  assert(ids().includes(created));
});

test('template conversion is staged and discarded if it fails or the source changes', async t => {
  const { ctx, ws, scope, make, apply, ids } = await setup(t);
  const source = await make();
  const service = scope.get(app.DocsService);
  const prepare = service.copyTemplateContent.bind(service);
  service.copyTemplateContent = async () => {
    throw new Error('private data');
  };
  await assert.rejects(apply(source), { code: 'unavailable' });
  assert.deepEqual(ids(), [source]);
  for (const edit of [{ title: 'Edited' }, { template: false }]) {
    service.copyTemplateContent = async (...args) => {
      await prepare(...args);
      await ctx.docs.updateMeta(ws, source, edit);
    };
    await assert.rejects(apply(source), { code: 'stale' });
    assert.deepEqual(ids(), [source]);
  }
});

test('a failed block clone cannot publish a blank note', async t => {
  const { scope, ids, make, apply, events } = await setup(t);
  const source = await make();
  const docs = scope.get(app.DocsService);
  const convert = docs.copyTemplateContent.bind(docs);
  docs.copyTemplateContent = async (...args) => {
    await convert(...args);
    const block = args[1].spaceDoc
      .getMap('blocks')
      .get(args[1].root.children[0].id);
    block.clone = () => {
      throw new Error('injected clone failure');
    };
  };
  events.length = 0;
  await assert.rejects(apply(source), { code: 'unavailable' });
  assert.deepEqual(ids(), [source]);
  assert(
    !events.some(event => event.docId !== source && event.kind === 'created')
  );
});

test('an unfinished native store transaction is detected and cleaned up before rejecting', async t => {
  const { scope, ids, make, apply, host, workspace } = await setup(t);
  const source = await make();
  const service = scope.get(app.DocsService);
  const original = service.createDoc.bind(service);
  service.createDoc = options =>
    original({
      ...options,
      docProps: {
        ...options.docProps,
        onStoreLoad(store, args) {
          const transact = store.transact;
          store.transact = () => {};
          try {
            options.docProps.onStoreLoad(store, args);
          } finally {
            store.transact = transact;
          }
        },
      },
    });
  const native = host.binding.documents(workspace);
  const discard = native.discard.bind(native);
  let removed = false;
  native.discard = async id => {
    await new Promise(setImmediate);
    await discard(id);
    removed = true;
  };
  await assert.rejects(apply(source), { code: 'unavailable' });
  assert(removed);
  assert.deepEqual(ids(), [source]);
});

test('a timed-out discard reports the unfinished copy and releases the workspace', async t => {
  const { workspace, scope, host, make, apply } = await setup(t);
  const source = await make();
  const native = host.binding.documents(workspace);
  const docs = scope.get(app.DocsService);
  const create = docs.createDoc.bind(docs);
  docs.createDoc = options => {
    create(options);
    throw new Error('injected failure');
  };
  const started = Promise.withResolvers();
  let active = 0;
  native.hold = () => {
    active++;
    return () => active--;
  };
  native.discard = () => {
    started.resolve();
    return new Promise(() => {});
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = apply(source);
  await Promise.race([
    started.promise,
    pending.then(() => assert.fail('created prematurely')),
  ]);
  assert.equal(active, 1);
  t.mock.timers.tick(10001);
  await assert.rejects(pending, {
    code: 'unavailable',
    message: /incomplete copy/,
  });
  assert.equal(active, 0);
});

test('cancelling while a converter is stuck releases the staged document', async t => {
  const { scope, ids, make, apply } = await setup(t);
  const source = await make();
  const started = Promise.withResolvers(),
    stop = Promise.withResolvers();
  let destroyed = 0;
  const controller = new AbortController();
  scope.get(app.DocsService).copyTemplateContent = async (_, store) => {
    store.spaceDoc.on('destroy', () => destroyed++);
    started.resolve();
    await stop.promise;
  };
  const pending = apply(source, { signal: controller.signal });
  try {
    await Promise.race([
      started.promise,
      pending.then(() => assert.fail('created prematurely')),
    ]);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(destroyed, 1);
    assert.deepEqual(ids(), [source]);
  } finally {
    stop.resolve();
  }
  await new Promise(setImmediate);
  assert.equal(destroyed, 1);
});

test('an aborted, disabled or revoked plugin cannot finish a pending template application', async t => {
  for (const reason of ['abort', 'account', 'revoke', 'rights']) {
    const { scope, make, apply, ids, host, server } = await setup(t, {
      cloud: true,
    });
    const source = await make();
    const docs = scope.get(app.DocsService);
    const convert = docs.copyTemplateContent.bind(docs);
    const controller = new AbortController();
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers();
    docs.copyTemplateContent = async (...args) => {
      await convert(...args);
      started.resolve();
      await finish.promise;
    };
    const pending = apply(source, { signal: controller.signal });
    await Promise.race([
      started.promise,
      pending.then(() => assert.fail('created prematurely')),
    ]);
    assert.deepEqual(ids(), [source]);
    if (reason === 'abort') controller.abort();
    if (reason === 'account') {
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    }
    if (reason === 'revoke')
      host.grants.set(host.entries.get(plugin), [write], false);
    if (reason === 'rights') {
      server.access.permissions.Workspace_CreateDoc = false;
      finish.resolve();
    }
    try {
      await assert.rejects(
        pending,
        reason === 'abort'
          ? { name: 'AbortError' }
          : { code: reason === 'account' ? 'closed' : 'permission_denied' }
      );
    } finally {
      finish.resolve();
    }
    assert.deepEqual(ids(), [source]);
  }
});
