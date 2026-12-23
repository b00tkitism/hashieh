import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const code = value => ({ code: value });

/** Flavours and texts of a note, as nested lists. */
function outline(blocks) {
  const read = key => {
    const block = blocks.get(key);
    return [
      block.get('sys:flavour').replace('affine:', ''),
      (block.get('prop:title') ?? block.get('prop:text'))?.toString(),
      ...block.get('sys:children').toArray().map(read),
    ].filter(item => item !== undefined);
  };
  const page = [...blocks.keys()].find(
    key => blocks.get(key).get('sys:flavour') === 'affine:page'
  );
  return read(page);
}
const written = [
  'page',
  'Plan',
  ['surface'],
  [
    'note',
    ['paragraph', 'Goals'],
    ['list', 'One', ['list', 'Below']],
    ['code', 'x = 1'],
  ],
];
const content = {
  title: 'Plan',
  blocks: [
    { flavour: 'affine:paragraph', text: 'Goals', props: { type: 'h1' } },
    {
      flavour: 'affine:list',
      text: 'One',
      children: [{ flavour: 'affine:list', text: 'Below' }],
    },
    { flavour: 'affine:code', text: 'x = 1' },
  ],
};

test('a note is created with its content and metadata, and stored', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws, take, text } = app;
  const tag = await ctx.tags.create(ws, { name: 'Work' });
  const due = await ctx.properties.create(ws, { name: 'Due', type: 'date' });
  take();
  const id = await ctx.docs.create(ws, {
    ...content,
    tags: [tag],
    properties: { [due]: '2026-12-31' },
    favorite: true,
    mode: 'edgeless',
    journal: '2026-12-24',
  });
  assert.deepEqual(outline(text(id)), written);
  const events = take();
  assert.deepEqual([events[0].kind, events[0].docId], ['created', id]);
  assert.ok(
    events.every(
      ({ source, origin }) => source === 'plugin' && origin === plugin
    )
  );

  // The same storage after a restart.
  const again = await openWorkspace(t, { name: ws.id });
  const [meta] = await again.ctx.properties
    .list(ws)
    .then(() => again.ctx.docs.meta(ws));
  assert.deepEqual(
    { ...meta, createdAt: typeof meta.createdAt },
    {
      ...app.ctx.docs.meta(ws)[0],
      createdAt: 'number',
    }
  );
  assert.equal(meta.id, id);
  assert.deepEqual(meta.tags, [tag]);
  assert.deepEqual(meta.properties, { [due]: '2026-12-31' });
  assert.equal(meta.mode, 'edgeless');
  assert.equal(meta.favorite, true);
  assert.equal(meta.journal, '2026-12-24');
  const saved = await again.ctx.docs.readBlocks(ws, id);
  assert.deepEqual(outline(app.text(id)), written);
  assert.equal(saved.length, app.text(id).size);
});

test('a note that is being created survives a switch of the workspace', async t => {
  const app = await openWorkspace(t);
  const { ctx, ws, host, workspace } = app;
  const { docListUpdated } = workspace.docCollection.slots;
  let id;
  const subscription = docListUpdated.subscribe(() => {
    [id] = workspace.docCollection.docs.keys();
    if (id) {
      subscription.unsubscribe();
      host.binding.set();
    }
  });
  const created = await ctx.docs.create(ws, content);
  assert.equal(created, id);
  const again = await openWorkspace(t, { name: ws.id });
  await again.ctx.docs.readBlocks(ws, id);
  assert.deepEqual(again.ctx.docs.list(ws), [id]);
  assert.equal((await again.ctx.docs.readBlocks(ws, id)).length, 7);

  // Before there is a note, the switch cancels it.
  const late = again.ctx.docs.create(ws, content);
  again.host.binding.set();
  await assert.rejects(late, { name: 'AbortError' });
  assert.equal(again.workspace.docCollection.docs.size, 1);
});

test('nothing is created from wrong input', async t => {
  const { ctx, ws, workspace } = await openWorkspace(t);
  const number = await ctx.properties.create(ws, { name: 'N', type: 'number' });
  const invalid = [
    { blocks: [{ flavour: 'affine:image' }] },
    { blocks: [{ flavour: 'affine:paragraph', props: { type: 'h9' } }] },
    { blocks: [{ flavour: 'affine:paragraph', text: 1 }] },
    {
      blocks: [
        { flavour: 'affine:code', children: [{ flavour: 'affine:list' }] },
      ],
    },
    { properties: { [number]: 'many' } },
    { journal: '2026-02-31' },
    { titel: 'Typo' },
  ];
  for (const init of invalid) {
    await assert.rejects(ctx.docs.create(ws, init), code('invalid'));
  }
  await assert.rejects(
    ctx.docs.create(ws, { tags: ['nowhere'] }),
    code('not_found')
  );
  await assert.rejects(
    ctx.docs.create(ws, { properties: { nowhere: 1 } }),
    code('not_found')
  );
  await assert.rejects(ctx.docs.create(ws, { signal: AbortSignal.abort() }));
  assert.equal(workspace.docCollection.docs.size, 0);
});

test('accounts and pages without the right to write create nothing', async t => {
  const { ctx, ws, host, workspace } = await openWorkspace(t);
  const asked = [];
  let answer = false;
  host.binding.permission = async (_, action, id) => {
    asked.push([action, id]);
    return answer;
  };
  await assert.rejects(ctx.docs.create(ws), code('permission_denied'));
  answer = undefined;
  await assert.rejects(ctx.docs.create(ws), code('offline'));
  const action = ['Workspace_CreateDoc', undefined];
  assert.deepEqual(asked, [action, action]);
  assert.equal(workspace.docCollection.docs.size, 0);

  const shared = await openWorkspace(t, {
    openOptions: { isSharedMode: true },
  });
  await assert.rejects(shared.ctx.docs.create(shared.ws), code('read_only'));
  await assert.rejects(
    shared.ctx.docs.trash(shared.ws, 'a'),
    code('read_only')
  );

  const reader = await openWorkspace(t, { manifest: { capabilities: [] } });
  await assert.rejects(
    reader.ctx.docs.create(reader.ws),
    code('missing_capability')
  );
});

test('a note that the storage does not confirm is reported', async t => {
  const { ctx, ws, engine, host, workspace } = await openWorkspace(t);
  await ctx.tags.list(ws);
  engine.waitForUpdated = (_, signal) =>
    new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason));
    });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const created = ctx.docs.create(ws, content);
  created.catch(() => {});
  for (let i = 0; i < 50 && !workspace.docCollection.docs.size; i++) {
    await new Promise(setImmediate);
  }
  assert.equal(workspace.docCollection.docs.size, 1);
  host.binding.set();
  t.mock.timers.tick(5000);
  await assert.rejects(created, code('timeout'));
});

test('copies have the content and tags of the note', async t => {
  const { ctx, ws, text, take, engine } = await openWorkspace(t);
  const tag = await ctx.tags.create(ws, { name: 'Work' });
  const id = await ctx.docs.create(ws, {
    ...content,
    tags: [tag],
    template: true,
  });
  take();
  const copy = await ctx.docs.duplicate(ws, id);
  assert.notEqual(copy, id);
  const [, , ...children] = outline(text(copy));
  const [, , ...original] = outline(text(id));
  assert.deepEqual(children, original);
  const [meta] = ctx.docs.meta(ws, [copy]);
  assert.deepEqual([meta.tags, meta.template], [[tag], false]);
  assert.notEqual(meta.title, '');
  assert.ok(
    take()
      .filter(({ docId }) => docId === copy)
      .every(({ source }) => source === 'plugin')
  );
  await engine.waitForUpdated(copy);
  await assert.rejects(ctx.docs.duplicate(ws, 'nowhere'), code('not_found'));
});

test('a note that is not on this device is not copied', async t => {
  const { ctx, ws, workspace } = await openWorkspace(t);
  workspace.docCollection.meta.addDocMeta({
    id: 'remote',
    title: 'Remote',
    tags: [],
    createDate: 1,
  });
  await assert.rejects(
    ctx.docs.duplicate(ws, 'remote'),
    code('not_downloaded')
  );
  assert.deepEqual(ctx.docs.list(ws), ['remote']);
});

test('notes go to Trash and come back', async t => {
  const { ctx, ws, take, host } = await openWorkspace(t);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  take();
  await ctx.docs.trash(ws, id);
  assert.deepEqual(ctx.docs.list(ws), []);
  assert.deepEqual(ctx.docs.list(ws, { trashed: true }), [id]);
  assert.deepEqual(ctx.docs.meta(ws), []);
  const [meta] = ctx.docs.meta(ws, [id]);
  assert.equal(meta.trashed, true);
  assert.equal(typeof meta.trashedAt, 'number');
  const kinds = () =>
    take().map(({ docId, kind, source }) => [docId, kind, source]);
  assert.deepEqual(kinds(), [[id, 'trashed', 'plugin']]);

  host.binding.permission = async (_, action) => action !== 'Doc_Restore';
  await assert.rejects(ctx.docs.restore(ws, id), code('permission_denied'));
  host.binding.permission = async () => true;
  await ctx.docs.restore(ws, id);
  assert.deepEqual(ctx.docs.list(ws), [id]);
  assert.equal(ctx.docs.meta(ws)[0].trashedAt, undefined);
  assert.deepEqual(kinds(), [[id, 'restored', 'plugin']]);
  await ctx.docs.restore(ws, id);
  assert.deepEqual(kinds(), []);
  await assert.rejects(ctx.docs.trash(ws, 'nowhere'), code('not_found'));
});

test('edits by the user while the server decides about Trash stay theirs', async t => {
  const { ctx, ws, take, scope, text, workspace } = await openWorkspace(t);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  const { list } = scope.get(app.DocsService);
  const record = list.docsMap$.value.get(id);
  const { moveToTrash } = record;
  const { spaceDoc } = workspace.docCollection.docs.get(id);
  const paragraph = [...text(id).values()].find(
    block => block.get('sys:flavour') === 'affine:paragraph'
  );
  const type = value =>
    spaceDoc.transact(
      () => paragraph.get('prop:text').insert(0, value),
      spaceDoc.clientID
    );
  const sources = () =>
    take().map(({ kind, source, self }) => [kind, source, self]);
  const wait = () => {
    const answer = Promise.withResolvers();
    const asked = Promise.withResolvers();
    record.moveToTrash = () => {
      asked.resolve();
      return answer.promise;
    };
    return { ...answer, asked: asked.promise };
  };
  take();

  const refused = wait();
  const denied = assert.rejects(
    ctx.docs.trash(ws, id),
    code('permission_denied')
  );
  await refused.asked;
  type('mine ');
  workspace.docCollection.meta.setDocMeta(id, { tags: ['work'] });
  assert.deepEqual(sources(), [
    ['content', 'user', false],
    ['metadata', 'user', false],
  ]);
  const error = new Error('No');
  error.name = 'DOC_ACTION_DENIED';
  refused.reject(error);
  await denied;
  assert.deepEqual(ctx.docs.list(ws), [id]);

  // A short change by the same plugin does not end the longer one.
  const accepted = wait();
  const trashed = ctx.docs.trash(ws, id);
  await accepted.asked;
  await ctx.docs.updateMeta(ws, id, { template: true });
  type('still ');
  assert.deepEqual(sources(), [
    ['metadata', 'plugin', true],
    ['content', 'user', false],
  ]);
  accepted.resolve(moveToTrash.call(record));
  await trashed;
  assert.deepEqual(sources(), [['trashed', 'plugin', true]]);
});
