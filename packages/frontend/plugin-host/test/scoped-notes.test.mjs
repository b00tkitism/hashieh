import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app } from './documents-fixture.mjs';
import { createHost, fixture } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { command, setup } from './scoped-notes-fixture.mjs';

const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };

test('scoped activation exposes only a narrow command and note context', async t => {
  const s = await setup(t);
  const { scoped } = s;
  assert.deepEqual(Object.keys(scoped).sort(), [
    'commands',
    'env',
    'permissions',
    'plugin',
    'scopedNotes',
    'signal',
  ]);
  assert.deepEqual(Object.keys(scoped.commands), ['register']);
  assert.deepEqual(Object.keys(scoped.permissions), ['has']);
  assert.equal(scoped.env.supports('scoped-notes'), true);
  assert.equal(scoped.permissions.has('notes.read'), true);
  assert.equal(scoped.permissions.has('notes.scoped'), true);
  assert.equal(scoped.permissions.has('net'), false);
  assert.throws(() => scoped.commands.register('someone.else', () => {}));
  const handler = scoped.commands.register(command, (...args) => args.length);
  assert.equal(
    await s.host.runHandler(s.entry, command, ['not for scoped code']),
    0
  );
  handler.dispose();
  for (const request of [
    { scope: 'workspace', actions: [] },
    { scope: 'selected', actions: ['write'] },
    { scope: 'current', actions: ['read', 'read'] },
    { scope: 'workspace', actions: ['search'] },
    { scope: 'arbitrary', actions: ['read'] },
    { scope: 'selected', actions: ['read'], ids: [s.c] },
  ])
    await assert.rejects(scoped.scopedNotes.request(request), invalid);
  assert.equal(s.reviews.length, 0);
});

test('one current note returns only text and its own identity, and closes on navigation', async t => {
  const s = await setup(t);
  const handle = await s.ask();
  assert.equal(handle.workspaceId, s.ws.id);
  assert.equal(handle.scope, 'current');
  assert.deepEqual(handle.actions, ['read']);
  assert.ok(handle.expiresAt > Date.now());
  assert.ok(handle.expiresAt <= Date.now() + 900000);
  assert.deepEqual(s.reviews[0].notes, [{ id: s.a, label: 'Approved note' }]);
  assert.deepEqual((await handle.list()).items, [
    { workspaceId: s.ws.id, id: s.a, title: 'Approved note' },
  ]);
  const result = await handle.read(s.a);
  assert.deepEqual(result, {
    id: s.a,
    workspaceId: s.ws.id,
    title: 'Approved note',
    text: 'Approved line',
    truncated: false,
    version: result.version,
  });
  await assert.rejects(handle.read(s.c), denied);
  await assert.rejects(handle.read(s.ws.id), denied);
  await assert.rejects(
    handle.append(s.a, { version: result.version, text: 'No' }),
    denied
  );
  await assert.rejects(
    handle.requestExport(s.a, { format: 'archive' }),
    denied
  );
  await assert.rejects(handle.requestPublication(s.a, 'page'), denied);
  await assert.rejects(
    handle.requestRole(s.a, { action: 'revoke', userId: 'bob' }),
    denied
  );
  await assert.rejects(s.ask(), { code: 'busy' });
  assert.equal(s.changes.length, 0);
  s.binding.set(s.workspace, s.b);
  assert.equal(handle.signal.aborted, true);
  await assert.rejects(handle.read(s.a));
});

test('selected notes page with lease-specific cursors and exclude the rest of the workspace', async t => {
  const s = await setup(t);
  const handle = await s.ask('selected');
  assert.deepEqual(
    s.reviews[0].notes.map(item => item.id).sort(),
    [s.a, s.b].sort()
  );
  const first = await handle.list({ limit: 1 });
  assert.ok(first.next);
  assert.notEqual(first.next, first.items[0].id);
  const second = await handle.list({ limit: 1, after: first.next });
  assert.equal(second.next, undefined);
  assert.deepEqual(
    [...first.items, ...second.items].map(row => row.id),
    [s.a, s.b].sort()
  );
  await assert.rejects(handle.list({ limit: 51 }), invalid);
  await assert.rejects(handle.read(s.c), denied);
  s.binding.set(s.workspace, s.c);
  assert.equal((await handle.read(s.b)).text, 'دوم');
  handle.dispose();
  handle.dispose();
  assert.equal(handle.signal.aborted, true);
  const another = await s.ask('selected');
  await assert.rejects(another.list({ after: first.next }), stale);
  await assert.rejects(handle.list());
});

test('review cancellation, caller abort and grant removal end exactly the matching approval', async t => {
  const s = await setup(t);
  s.control.approve = () => false;
  assert.equal(await s.ask(), null);
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();
  s.control.approve = question => {
    started.resolve(question);
    return hold.promise;
  };
  const stop = new AbortController();
  const waiting = s.ask('current', ['read'], { signal: stop.signal });
  const question = await started.promise;
  stop.abort();
  await assert.rejects(waiting);
  assert.equal(question.signal.aborted, true);
  hold.resolve(true);
  s.control.approve = () => true;
  const a = await s.ask();
  s.grant('notes.scoped', false);
  assert.equal(a.signal.aborted, true);
  await assert.rejects(s.ask(), denied);
  s.grant('notes.scoped', true);
  const b = await s.ask();
  await assert.rejects(a.read(s.a));
  assert.equal((await b.read(s.a)).text, 'Approved line');
  s.entry.lifetime.dispose();
  assert.equal(b.signal.aborted, true);
});

test('append consumes the latest exact revision once and rejects intervening edits', async t => {
  const s = await setup(t);
  const handle = await s.ask('current', ['read', 'write']);
  const append = (version, text = 'New line') =>
    handle.append(s.a, { version, text });
  const first = await handle.read(s.a);
  const second = await handle.read(s.a);
  await assert.rejects(append(first.version), stale);
  await assert.rejects(append(second.version, 'a\nb'), invalid);
  assert.deepEqual(await append(second.version), { status: 'saved' });
  await assert.rejects(append(second.version), stale);
  const third = await handle.read(s.a);
  assert.equal(third.text, 'Approved line\nNew line');
  await s.ctx.docs.edit(s.ws, s.a, doc =>
    doc.records(s.first).set('other', 'hidden edit')
  );
  await assert.rejects(append(third.version), stale);
  assert.equal((await handle.read(s.a)).text, third.text);
});

test('folder membership follows nested document links but never expands to new links or linked collections', async t => {
  const s = await setup(t);
  const { ctx, ws } = s;
  const folder = await ctx.folders.create(ws, { name: 'Work' });
  const nested = await ctx.folders.create(ws, {
    name: 'Nested',
    parentId: folder,
  });
  await ctx.folders.addDoc(ws, nested, s.a);
  const collection = await ctx.collections.create(ws, {
    name: 'Other',
    docIds: [s.c],
  });
  await ctx.folders.addLink(ws, folder, {
    kind: 'collection',
    targetId: collection,
  });
  s.control.chosen = [folder];
  const handle = await s.ask('folder');
  assert.deepEqual(s.reviews[0].target, { id: folder, label: 'Work' });
  assert.deepEqual(
    (await handle.list()).items.map(row => row.id),
    [s.a]
  );
  await assert.rejects(handle.read(s.c), denied);
  await ctx.folders.addDoc(ws, nested, s.b);
  await assert.rejects(handle.read(s.b), denied);
  assert.equal((await handle.read(s.a)).text, 'Approved line');
  await ctx.folders.removeDoc(ws, nested, s.a);
  await assert.rejects(handle.read(s.a));
  assert.equal(handle.signal.aborted, true);
});

test('native collection membership is capped at the approved set even after new matches', async t => {
  const s = await setup(t);
  const { ctx, ws } = s;
  const id = await ctx.collections.create(ws, { name: 'Ready', docIds: [s.a] });
  s.control.chosen = [id];
  const handle = await s.ask('collection');
  assert.deepEqual(s.reviews[0].target, { id, label: 'Ready' });
  await ctx.collections.addDoc(ws, id, s.b);
  await assert.rejects(handle.read(s.b), denied);
  assert.equal((await handle.read(s.a)).title, 'Approved note');
  await ctx.collections.removeDoc(ws, id, s.a);
  await assert.rejects(handle.read(s.a));
  assert.equal(handle.signal.aborted, true);
});

test('only explicit whole-workspace approval includes future readable notes', async t => {
  const s = await setup(t, true);
  s.visible.delete(s.c);
  const handle = await s.ask('workspace');
  assert.deepEqual(s.reviews[0].notes, []);
  assert.equal(s.reviews[0].workspace.id, s.ws.id);
  const added = await s.make('Later', 'Ready');
  s.visible.add(added);
  assert.deepEqual(
    (await handle.list()).items.map(item => item.id).sort(),
    [s.a, s.b, added].sort()
  );
  assert.equal((await handle.read(added)).text, 'Ready');
  await assert.rejects(handle.read(s.c));
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  assert.equal(handle.signal.aborted, true);
  await assert.rejects(handle.read(added));
});

test('scope approval for exports does not skip native destination and content review or authorize linked pages', async t => {
  const s = await setup(t);
  const handle = await s.ask('current', ['read', 'export']);
  const send = id => handle.requestExport(id, { format: 'archive' });
  await assert.rejects(send(s.b), denied);
  assert.equal(s.changes.length, 0);
  assert.equal((await send(s.a)).status, 'cancelled');
  assert.equal(s.saved.length, 0);
  s.control.confirm = () => true;
  assert.equal((await send(s.a)).status, 'saved');
  assert.equal(s.saved.length, 1);
  s.text(s.a)
    .get(s.first)
    .get('prop:text')
    .insert(0, ' ', {
      reference: { type: 'LinkedPage', pageId: s.c },
    });
  await assert.rejects(send(s.a), denied);
  assert.equal(s.saved.length, 1);
  assert.equal(s.changes.length, 2);
});

test('a late approval cannot expose a renamed note or survive workspace membership revocation', async t => {
  const s = await setup(t, true);
  const ready = Promise.withResolvers(),
    reply = Promise.withResolvers();
  s.control.approve = () => {
    ready.resolve();
    return reply.promise;
  };
  const choosing = s.ask();
  await ready.promise;
  s.topic('workspace.members.changed').next({ changed: true });
  reply.resolve(true);
  await assert.rejects(choosing);
  assert.equal(s.reviews[0].signal.aborted, true);
  s.control.approve = async () => {
    await s.ctx.docs.updateMeta(s.ws, s.a, { title: 'Other name' });
    return true;
  };
  await assert.rejects(s.ask());
});

test('a delayed write permission reply after revocation cannot append to the approved note', async t => {
  const s = await setup(t, true);
  const handle = await s.ask('current', ['read', 'write']);
  const { version } = await handle.read(s.a);
  const ready = Promise.withResolvers(),
    reply = Promise.withResolvers();
  s.binding.permission = async (_workspace, action, id) => {
    if (action === 'Doc_Update' && id === s.a) {
      ready.resolve();
      return reply.promise;
    }
    return true;
  };
  const writing = handle.append(s.a, { version, text: 'Do not save' });
  await Promise.race([ready.promise, writing]);
  s.grant('workspace.write', false);
  reply.resolve(true);
  await assert.rejects(writing);
  assert.equal(handle.signal.aborted, true);
  assert.ok(
    !(await s.ctx.docs.readBlocks(s.ws, s.a)).some(
      row => row.text === 'Do not save'
    )
  );
});

test('each sensitive action requires its own live manifest grants before any review', async t => {
  const s = await setup(t, true);
  for (const [action, permission] of [
    ['write', 'workspace.write'],
    ['export', 'notes.export'],
    ['share', 'links.publish'],
    ['manage', 'grants.manage'],
  ]) {
    s.grant(permission, false);
    await assert.rejects(s.ask('current', ['read', action]), denied);
    s.grant(permission, true);
  }
  assert.equal(s.reviews.length, 0);
});

test('native exclusions also apply to manually selected collection members', async t => {
  const s = await setup(t);
  const empty = await s.ctx.journals.ensure(s.ws, '2026-03-16');
  const pages = s.workspace.rootYDoc.getMap('meta').get('pages').toArray();
  pages.find(page => page.get('id') === empty).delete('updatedDate');
  const id = await s.ctx.collections.create(s.ws, {
    name: 'With a journal',
    docIds: [empty, s.a],
  });
  s.control.chosen = [id];
  assert.deepEqual(await s.ctx.collections.docs(s.ws, id), [s.a]);
  const handle = await s.ask('collection');
  assert.deepEqual(
    (await handle.list()).items.map(row => row.id),
    [s.a]
  );
  await assert.rejects(handle.read(empty), denied);
});

for (const reason of ['untag', 'delete tag']) {
  test('native filter membership closes immediately on ' + reason, async t => {
    const s = await setup(t);
    const tag = await s.ctx.tags.create(s.ws, { name: 'Included' });
    await s.ctx.docs.updateMeta(s.ws, s.a, { tags: [tag] });
    const id = await s.ctx.collections.create(s.ws, { name: 'Filtered' });
    s.scope.get(app.CollectionStore).updateCollectionInfo(id, {
      allowList: [],
      rules: {
        filters: [
          { type: 'system', key: 'tags', method: 'include-all', value: tag },
        ],
      },
    });
    s.control.chosen = [id];
    const handle = await s.ask('collection');
    assert.deepEqual(
      s.reviews[0].notes.map(row => row.id),
      [s.a]
    );
    if (reason === 'untag')
      await s.ctx.docs.updateMeta(s.ws, s.a, { tags: [] });
    else await s.ctx.tags.remove(s.ws, tag);
    await assert.rejects(handle.read(s.a));
    assert.equal(handle.signal.aborted, true);
  });
}

test('shared filters verify the live published list before approval and on every delivery', async t => {
  const s = await setup(t, true);
  const id = await s.ctx.collections.create(s.ws, {
    name: 'Private notes',
    docIds: [s.b],
  });
  s.scope.get(app.CollectionStore).updateCollectionInfo(id, {
    rules: {
      filters: [
        { type: 'system', key: 'shared', method: 'is', value: 'false' },
      ],
    },
  });
  const published = new Set([s.b, s.c]);
  let checks = 0;
  s.server.gql = async ({ variables, context }) => {
    checks++;
    assert.equal(variables.workspaceId, s.ws.id);
    assert.ok(context.signal);
    return {
      workspace: {
        publicDocs: [...published].map(id => ({ id, mode: 'Page' })),
      },
    };
  };
  s.control.chosen = [id];
  const handle = await s.ask('collection');
  assert.deepEqual(
    s.reviews[0].notes.map(row => row.id).sort(),
    [s.a, s.b].sort()
  );
  await assert.rejects(handle.read(s.c), denied);
  assert.equal((await handle.read(s.b)).title, 'Second note');
  const before = checks;
  published.add(s.a);
  await assert.rejects(handle.list());
  assert.ok(checks > before);
  assert.equal(handle.signal.aborted, true);
});

test('title rules wait for indexing before revealing anything and refresh on read', async t => {
  const s = await setup(t);
  const id = await s.ctx.collections.create(s.ws, { name: 'Search' });
  s.scope.get(app.CollectionStore).updateCollectionInfo(id, {
    rules: {
      filters: [
        { type: 'system', key: 'title', method: 'match', value: 'Approved' },
      ],
    },
  });
  const { collections } = s.binding.organisation(s.workspace);
  const ready = Promise.withResolvers(),
    indexed = Promise.withResolvers();
  let current = [s.a],
    waited = 0;
  collections.waitForTitles = async () => {
    waited++;
    ready.resolve();
    await indexed.promise;
  };
  const native = collections.preview;
  collections.preview = (filters, manual, next, ...rest) => {
    if (!filters.some(filter => filter.key === 'title'))
      return native(filters, manual, next, ...rest);
    next(current);
    return () => {};
  };
  s.control.chosen = [id];
  const pending = s.ask('collection');
  await Promise.race([ready.promise, pending]);
  assert.equal(s.reviews.length, 0);
  indexed.resolve();
  const handle = await pending;
  const before = waited;
  current = [];
  await assert.rejects(handle.read(s.a));
  assert.ok(waited > before);
  assert.equal(handle.signal.aborted, true);
});

test('a remote publication during native export review removes a private collection member before dispatch', async t => {
  const s = await setup(t, true);
  const id = await s.ctx.collections.create(s.ws, { name: 'Private notes' });
  s.scope.get(app.CollectionStore).updateCollectionInfo(id, {
    rules: {
      filters: [
        { type: 'system', key: 'shared', method: 'is', value: 'false' },
      ],
    },
  });
  const published = [];
  s.server.gql = async () => ({ workspace: { publicDocs: published } });
  s.control.chosen = [id];
  const handle = await s.ask('collection', ['read', 'export']);
  s.control.confirm = () => {
    published.push({ id: s.a, mode: 'Page' });
    return true;
  };
  await assert.rejects(handle.requestExport(s.a, { format: 'archive' }));
  assert.equal(s.changes.length, 1);
  assert.equal(s.saved.length, 0);
  assert.equal(handle.signal.aborted, true);
});

test('scoped modules cannot acquire startup services through configure or migrateSettings', async () => {
  const id = 'org.example.scoped-notes';
  for (const hook of ['configure', 'migrateSettings']) {
    const host = createHost({}, app.Host);
    let called = false;
    const source = fixture(
      id,
      {
        sdkVersion: '1.1.0',
        requiredFeatures: ['scoped-notes'],
        capabilities: ['notes.scoped', 'notes.read'],
        contributes: { commands: [{ id: command, title: 'Read' }] },
      },
      {
        [hook]: () => {
          called = true;
        },
      }
    );
    await host.load([source]);
    await host.start();
    await assert.rejects(host.activate(id));
    assert.equal(called, false);
    assert.equal(host.entries.get(id).status, 'failed');
  }
});

test('removing the scoped context in an update prompts for general note access', async () => {
  const options = { define: { BUILD_CONFIG: 'globalThis.testBuild' } };
  const { manifest } = await loadModule('../src/manifest.ts', {}, {}, options);
  const { newPermissions, permissionText } = await loadModule(
    '../src/permissions.ts',
    {},
    {},
    options
  );
  const prior = manifest.parse(
    fixture('org.example.scoped-notes', {
      sdkVersion: '1.1.0',
      requiredFeatures: ['scoped-notes'],
      capabilities: ['notes.scoped', 'notes.read'],
      contributes: { commands: [{ id: command, title: 'Read' }] },
    }).manifest
  );
  const next = manifest.parse({
    ...prior,
    version: '1.0.1',
    requiredFeatures: undefined,
    capabilities: [],
  });
  assert.deepEqual(newPermissions(prior, next), [
    permissionText(next, 'read').name,
  ]);
  assert.deepEqual(newPermissions(prior, prior), []);
});
