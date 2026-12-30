import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const grant = 'editor.fields',
  read = 'notes.read',
  write = 'workspace.write';
const perms = [grant, read, write];
const invalid = { code: 'invalid' },
  missing = { code: 'missing_capability' };
const targets = [
  'document-title',
  'database-title',
  'table-cell',
  'database-text',
  'database-row-title',
];
const rule = { match: /->/u, replace: () => '→' };
const completion = {
  trigger: ':',
  provide: () => [{ title: 'انجام', text: 'done' }],
};
const spec = { id: 'terms', targets, rule, completion };
async function setup(t, cloud = false, capabilities = perms) {
  const space = await collaboration(t, {
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: { capabilities },
  });
  const { ctx, host } = space;
  const entry = host.entries.get(plugin);
  const context = {
    host,
    entry,
    check: name => host.grants.check(entry, name),
  };
  const register = options =>
    ctx.editor.registerEditingContext({ ...spec, ...options });
  const source = options =>
    app.editingSource(context, { ...spec, ...options }, ctx.docs.get);
  const set = (name, enabled) => host.grants.set(entry, [name], enabled);
  return { ...space, register, source, set };
}

test('registration requires field consent and note read access, writing only for rules and choices', async t => {
  for (const name of perms) {
    const s = await setup(
      t,
      false,
      perms.filter(n => n !== name)
    );
    assert.throws(() => s.register(), missing);
    const validate = () =>
      s.register({
        rule: undefined,
        completion: undefined,
        validate: () => {},
      });
    if (name === write) validate().dispose();
    else assert.throws(validate, missing);
  }
  const s = await setup(t);
  assert(s.ctx.env.supports('editing-contexts'));
  for (const bad of [
    { id: '' },
    { targets: [] },
    { targets: ['table-cell', 'table-cell'] },
    { targets: ['password'] },
    { validate: 'x' },
    { rule: { match: 'abc', replace() {} } },
    { rule: { match: /abc/, replace: true } },
    { completion: { trigger: '', provide() {} } },
    { completion: { ...completion, apply() {} } },
    { rule: undefined, completion: undefined },
    { html: 'ignored' },
  ])
    assert.throws(() => s.register(bad), invalid);
  for (const trigger of ['/', '@', '[[', '【【'])
    assert.throws(
      () => s.register({ completion: { ...completion, trigger } }),
      { code: 'conflict' }
    );
  const first = s.register();
  assert.throws(() => s.register(), { code: 'conflict' });
  for (const id of ['one', 'two', 'three']) s.register({ id });
  assert.throws(() => s.register({ id: 'extra' }), { code: 'limit' });
  first.dispose();
  first.dispose();
  s.register().dispose();
});

async function native(t, cloud = false) {
  const s = await setup(t, cloud);
  const { ctx, ws, workspace, server, host } = s;
  const docId = await ctx.docs.create(ws, {
    title: 'Document ->',
    blocks: [
      { flavour: 'affine:table', props: { cells: [['Cell ->', 'spare']] } },
      {
        flavour: 'affine:database',
        props: {
          title: 'Database ->',
          columns: [{ id: 'details', name: 'Details', type: 'rich-text' }],
          rows: [{ title: 'Title ->', details: 'Detail ->' }],
        },
      },
    ],
  });
  const visible = new Set([docId]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(id => visible.has(id)).toSorted(),
    hasMore: false,
  });
  host.binding.set(workspace, docId);
  const doc = await ctx.docs.get(ws, docId);
  t.after(() => doc.dispose());
  const editor = {
    store: workspace.docCollection.docs
      .get(docId)
      .getStore({ id: docId })
      .load(),
  };
  const blocks = editor.store.spaceDoc.getMap('blocks');
  const idOf = flavour =>
    [...blocks].find(([, block]) => block.get('sys:flavour') === flavour)[0];
  const page = idOf('affine:page'),
    db = idOf('affine:database'),
    table = idOf('affine:table');
  const row = doc.database(db).rows()[0].id;
  const cells = blocks.get(db).get('prop:cells');
  const key = [...blocks.get(table).keys()].find(
    key => key.startsWith('prop:cells.') && key.endsWith('.text')
  );
  const [rowId, columnId] = key.slice(11, -5).split(':');
  const field = (target, blockId, text, ids = {}) => ({
    editor,
    field: { target, blockId, workspaceId: ws.id, docId, ...ids },
    text,
    before: text.toString(),
    offset: text.length,
  });
  const edits = [
    field('document-title', page, blocks.get(page).get('prop:title')),
    field('database-title', db, blocks.get(db).get('prop:title')),
    field('table-cell', table, blocks.get(table).get(key), { rowId, columnId }),
    field('database-text', db, cells.get(row).get('details').get('value'), {
      rowId: row,
      columnId: 'details',
    }),
    field('database-row-title', db, blocks.get(row).get('prop:text'), {
      rowId: row,
      columnId: 'title',
    }),
  ];
  const open = (edit, live = () => true, source = s.source()) => {
    const stop = new AbortController();
    t.after(() => stop.abort());
    return { stop, session: app.editingSession(source, edit, stop, live) };
  };
  return { ...s, doc, edits, blocks, db, table, key, rowId, visible, open };
}

test('five native field identities and writes are backed by the same Y.Text objects', async t => {
  const { edits, blocks, open, doc, db, table } = await native(t);
  assert.deepEqual(
    edits.map(e => e.field.target),
    targets
  );
  for (const edit of edits) {
    assert.equal(
      app.ownsField(blocks, edit.field, edit.text),
      true,
      edit.field.target
    );
    for (const other of edits.filter(e => e !== edit))
      assert.equal(app.ownsField(blocks, edit.field, other.text), false);
    const { stop, session } = open(edit);
    await session.authorize();
    const result = session.source.rule(edit);
    assert.deepEqual(result, { start: edit.offset - 2, text: '→' });
    assert(await session.commit(result.start, result.text, () => {}));
    assert.equal(edit.text.toString(), edit.before.slice(0, -2) + '→');
    assert(app.ownsField(blocks, edit.field, edit.text));
    stop.abort();
  }
  const database = doc.database(db);
  assert.equal(database.title, 'Database →');
  assert.equal(database.rows()[0].title, 'Title →');
  assert.equal(database.rows()[0].cells.details, 'Detail →');
  assert.deepEqual(doc.blocks().find(b => b.id === table).props.cells, [
    ['Cell →', 'spare'],
  ]);
});

test('wrong column types, deleted lines, detached rows and recycled cells are rejected', async t => {
  const { edits, blocks, db, table, key, rowId } = await native(t);
  const [, , cell, detail, title] = edits;
  const owns = edit => app.ownsField(blocks, edit.field, edit.text);
  const columns = blocks.get(db).get('prop:columns');
  columns
    .toArray()
    .find(c => c.get('id') === 'details')
    .set('type', 'number');
  assert(!owns(detail));
  blocks.get(db).get('sys:children').delete(0, 1);
  assert(!owns(title));
  blocks.get(table).delete('prop:rows.' + rowId + '.rowId');
  assert.throws(() => owns(cell), { code: 'not_found' });
  blocks.get(table).set(key, new Y.Text(cell.before));
  assert(!owns(cell));
});

test('rules use the exact line suffix and preserve marks without overwriting objects or splitting Unicode', async t => {
  const s = await setup(t);
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  const text = doc.getText('test');
  text.insert(0, 'first\n🌱 -> tail', { bold: true });
  const edit = {
    text,
    before: text.toString(),
    offset: 11,
    field: { target: 'table-cell' },
  };
  const source = s.source();
  assert.deepEqual(source.rule(edit), { start: 9, text: '→' });
  assert.equal(source.rule({ ...edit, offset: text.length }), undefined);
  assert.throws(() => app.replaceable(edit, 7, 'x'), invalid);
  for (const key of ['code', 'reference', 'mention', 'footnote', 'latex']) {
    text.format(9, 1, { [key]: true });
    assert.equal(source.rule(edit), undefined);
    assert(!app.replaceField(edit, 9, 'changed'));
    text.format(9, 1, { [key]: null });
  }
  assert(app.replaceField(edit, 9, '→'));
  assert.equal(text.toString(), 'first\n🌱 → tail');
  assert(text.toDelta().every(run => run.attributes.bold));
});

test('callbacks get copied identifiers, synchronous validation, bounded plain choices and cancellable work', async t => {
  const { source, edits } = await native(t);
  const edit = edits[2];
  const validate = source({
    validate({ field, text, offset }) {
      assert.deepEqual(field, edit.field);
      field.target = 'changed';
      assert.equal(text, edit.before);
      assert.equal(offset, edit.offset);
      return 'پیام <plain>';
    },
  });
  assert.equal(validate.validate(edit), 'پیام <plain>');
  assert.equal(edit.field.target, 'table-cell');
  for (const bad of [
    '',
    '\u202eBAD',
    'x'.repeat(257),
    { html: 'x' },
    Promise.resolve('async'),
  ])
    assert.throws(
      () => source({ validate: () => bad }).validate(edit),
      invalid
    );
  for (const bad of ['\n', '\ud800', 42, Promise.resolve('later')])
    assert.throws(
      () => source({ rule: { ...rule, replace: () => bad } }).rule(edit),
      invalid
    );
  edit.text.insert(edit.offset, ' :term');
  edit.before = edit.text.toString();
  edit.offset = edit.text.length;
  const stop = new AbortController();
  const complete = provide =>
    source({ completion: { trigger: ':', provide } }).complete(
      edit,
      stop.signal
    );
  assert.deepEqual(
    await complete((query, { field, signal }) => {
      assert.equal(query, 'term');
      assert.equal(signal.aborted, false);
      assert.deepEqual(field, edit.field);
      assert.notEqual(field, edit.field);
      return [{ title: 'الف' }, { title: 'ب', text: 'B' }];
    }),
    [
      { item: { title: 'الف', text: 'الف' }, start: 8 },
      { item: { title: 'ب', text: 'B' }, start: 8 },
    ]
  );
  for (const bad of [
    [{ title: 'x', url: 'https://test.invalid' }],
    [{ title: '\n' }],
    [{ title: 'x', text: '\u202e' }],
    Array.from({ length: 7 }, () => ({ title: 'many' })),
    false,
  ])
    await assert.rejects(
      complete(() => bad),
      invalid
    );
  const pending = complete(() => new Promise(() => {}));
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('fresh cloud access is checked before invoking callbacks and before any edit', async t => {
  const s = await native(t, true);
  const edit = s.edits[1];
  const { session } = s.open(edit);
  s.visible.clear();
  await assert.rejects(session.authorize(), { code: 'permission_denied' });
  s.visible.add(edit.field.docId);
  await session.authorize();
  s.host.binding.permission = async () => false;
  await assert.rejects(
    session.commit(0, 'new', () => assert.fail()),
    { code: 'permission_denied' }
  );
  assert.equal(edit.text.toString(), edit.before);
});

test('a late approval cannot write after selection change, cancellation, lost consent or account switch', async t => {
  const s = await native(t, true);
  const edit = s.edits[2];
  for (const what of ['caret', 'cancel', ...perms, 'account']) {
    let live = true;
    const { session, stop } = s.open(edit, () => live);
    await session.authorize();
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    s.host.binding.permission = async (_, action, id, mode) => {
      arrived.resolve({ action, id, mode });
      return release.promise;
    };
    const pending = session.commit(0, 'new', () => assert.fail('stale write'));
    assert.deepEqual(await arrived.promise, {
      action: 'Doc_Update',
      id: edit.field.docId,
      mode: 'fresh',
    });
    if (what === 'caret') live = false;
    if (what === 'cancel') stop.abort();
    if (perms.includes(what)) {
      s.set(what, false);
      assert(session.signal.aborted);
      s.set(what, true);
    }
    if (what === 'account') s.server.account$.next({ id: 'other' });
    release.resolve(true);
    await assert.rejects(pending);
    assert.equal(edit.text.toString(), edit.before);
    s.host.binding.permission = async () => true;
    stop.abort();
  }
});

test('a replacement cannot erase the separator between identical native references', async t => {
  const s = await setup(t);
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  const text = doc.getText('protected');
  const ref = { reference: { type: 'LinkedPage', pageId: 'same' } };
  text.insert(0, ' ', ref);
  text.insert(1, '->', {});
  text.insert(3, ' ', ref);
  const edit = {
    text,
    before: text.toString(),
    offset: 3,
    field: { target: 'table-cell' },
  };
  const before = text.toDelta();
  const result = s.source({ rule: { ...rule, replace: () => '' } });
  assert.throws(() => result.rule(edit), invalid);
  assert(!app.replaceField(edit, 1, ''));
  assert.deepEqual(text.toDelta(), before);
  assert(app.replaceField(edit, 1, '→'));
  assert.deepEqual(text.toDelta(), [
    { insert: ' ', attributes: ref },
    { insert: '→' },
    { insert: ' ', attributes: ref },
  ]);
});

test('a timed-out provider gets its own abort while validation is still active', async t => {
  const s = await setup(t);
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  const text = doc.getText('provider');
  text.insert(0, ' :slow');
  const edit = {
    text,
    before: text.toString(),
    offset: text.length,
    field: { target: 'document-title' },
  };
  const stop = new AbortController();
  t.after(() => stop.abort());
  let signal;
  const source = s.source({
    completion: {
      ...completion,
      provide: (_query, request) => {
        signal = request.signal;
        return new Promise(() => {});
      },
    },
  });
  const keepAlive = setTimeout(() => {}, 10000);
  t.after(() => clearTimeout(keepAlive));
  await assert.rejects(source.complete(edit, stop.signal), { code: 'timeout' });
  assert(signal.aborted);
  assert(!stop.signal.aborted);
});
