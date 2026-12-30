import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin, memory } from './host-fixture.mjs';

const capabilities = [
  'records.read',
  'records.write',
  'records.manage',
  'records.share',
  'records.files.read',
  'records.files.write',
];
const type = 'entry';
const source = {
  type,
  version: 1,
  fields: [
    { key: 'code', kind: 'text', required: true, unique: true },
    { key: 'file', kind: 'attachment' },
    { key: 'link', kind: 'reference', targetType: type },
    { key: 'private', kind: 'text', read: 'admin', write: 'admin' },
  ],
};
const renames = [
  { from: 'code', to: 'name' },
  { from: 'file', to: 'attachment' },
  { from: 'link', to: 'parent' },
];
const reverse = {
  direction: 'rollback',
  fromVersion: 2,
  renames: renames.map(({ from, to }) => ({ from: to, to: from })),
};
const target = {
  type,
  version: 2,
  fields: [
    ...source.fields.map(field => ({
      ...field,
      key: renames.find(r => r.from === field.key)?.to ?? field.key,
    })),
    { key: 'extra', kind: 'number' },
  ],
};
const stale = { code: 'stale' },
  version = { code: 'version' },
  denied = { code: 'permission_denied' },
  conflict = { code: 'conflict' };
const upgrade = { fromVersion: 1, renames };

async function build(
  t,
  definition = source,
  {
    name,
    cloud = false,
    storage = memory(),
    grants = capabilities,
    companions = [],
  } = {}
) {
  const review = { log: [], decide: () => true };
  const s = await collaboration(t, {
    name,
    cloud,
    personal: true,
    manifest: { sdkVersion: '1.1.0', capabilities: grants },
    plugin: {
      configure(host) {
        host.registerRecordType(definition);
        for (const other of companions) host.registerRecordType(other);
      },
      activate(ctx) {
        return ctx;
      },
    },
    hostOptions: {
      storage,
      async confirmChange(change) {
        review.log.push(change);
        return review.decide(change);
      },
    },
  });
  const { ctx, ws } = s;
  const entry = s.host.entries.get(plugin);
  if (cloud) {
    const approval = 'sha256:' + '1'.repeat(64);
    Object.assign(entry.source, {
      approval,
      savedApproval: approval,
      hashes: new Set([approval]),
    });
    s.server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
  }
  const api = ctx.records;
  const prepare = () => api.prepare(ws, type);
  const create = (values, id = crypto.randomUUID()) =>
    api.create(ws, { type, id, values });
  const get = id => api.get(ws, { type, id });
  const preview = (plan = upgrade) => api.previewMigration(ws, type, plan);
  const grant = (name, on) => s.host.grants.set(entry, [name], on);
  const next = (schema = target, options = {}) =>
    build(t, schema, { name: ws.id, ...options });
  return {
    ...s,
    review,
    api,
    entry,
    storage,
    grant,
    create,
    get,
    prepare,
    preview,
    next,
  };
}

test('migration preserves files, unique values, references and saved views on upgrade and exact rollback', async t => {
  const original = await build(t);
  await original.prepare();
  const parent = (await original.create({ code: 'parent' })).record;
  const id = crypto.randomUUID();
  const file = await original.api.stageAttachment(
    original.ws,
    { type, id, field: 'file' },
    new Blob(['متن'])
  );
  const row = (
    await original.create(
      { code: 'A', file, link: parent.id, private: 'kept' },
      id
    )
  ).record;
  const view = await original.api.views.save(original.ws, type, {
    definition: {
      name: 'List',
      layout: 'table',
      visibility: 'private',
      columns: ['code', 'link'],
      query: {},
      default: true,
    },
  });
  const current = await original.next();
  await assert.rejects(current.prepare(), version);
  const preview = await current.preview();
  assert.equal(preview.completed, 0);
  assert.equal(preview.total, 2);
  assert.deepEqual(preview.optional, ['extra']);
  assert.deepEqual(preview.renames, renames);
  preview.renames.splice(0, 1);
  preview.optional.push('injected');
  assert.equal(await preview.apply(), 'complete');
  assert.deepEqual(current.review.log[0].renames, renames);
  assert.deepEqual(current.review.log[0].optional, ['extra']);
  assert.equal(current.review.log[0].kind, 'record-migration');
  const moved = await current.get(id);
  assert.equal(moved.schemaVersion, 2);
  assert.deepEqual(moved.values, {
    name: 'A',
    attachment: file,
    parent: parent.id,
    private: 'kept',
  });
  assert.equal(
    (await current.create({ name: 'A' })).issues[0].code,
    'duplicate'
  );
  const blob = await current.api.readAttachment(current.ws, {
    type,
    id,
    field: 'attachment',
    file,
  });
  assert.equal(await blob.text(), 'متن');
  const mapped = (await current.api.views.list(current.ws, type))[0];
  assert.deepEqual(mapped.definition.columns, ['name', 'parent']);
  assert.equal(mapped.link, view.link);
  await assert.rejects(original.get(id), version);
  await assert.rejects(
    original.api.readAttachment(original.ws, { type, id, field: 'file', file }),
    version
  );
  const back = await original.preview(reverse);
  assert.equal(back.direction, 'rollback');
  assert.equal(await back.apply(), 'complete');
  const restored = await original.get(id);
  assert.deepEqual(restored.values, row.values);
  assert.notEqual(restored.version, row.version);
  assert.equal(
    await (
      await original.api.readAttachment(original.ws, {
        type,
        id,
        field: 'file',
        file,
      })
    ).text(),
    'متن'
  );
  assert.deepEqual(
    (await original.api.views.list(original.ws, type))[0].definition,
    view.definition
  );
  await assert.rejects(current.get(id), version);
  await assert.rejects(
    original.api.update(original.ws, row, { code: 'stale' }),
    stale
  );
});

test('migration interruption commits only the validation cursor; a restarted release resumes without skipping pages', async t => {
  const original = await build(t);
  await original.prepare();
  const ids = [];
  for (let n = 0; n < 53; n++)
    ids.push((await original.create({ code: String(n) })).record.id);
  const current = await original.next();
  const first = await current.preview();
  const steps = [];
  const cancel = new AbortController();
  await assert.rejects(
    first.apply({
      signal: cancel.signal,
      onProgress: page => {
        steps.push(page);
        cancel.abort();
      },
    })
  );
  assert.deepEqual(steps, [{ completed: 50, total: 53 }]);
  assert.equal((await original.get(ids[0])).values.code, '0');
  await assert.rejects(current.get(ids[0]), version);
  await assert.rejects(first.apply(), stale);
  const reopened = await original.next(target, { storage: current.storage });
  const resume = await reopened.preview();
  assert.equal(resume.completed, 50);
  assert.equal(
    await resume.apply({ onProgress: page => steps.push(page) }),
    'complete'
  );
  assert.deepEqual(steps, [
    { completed: 50, total: 53 },
    { completed: 53, total: 53 },
  ]);
  for (const [index, id] of ids.entries())
    assert.equal((await reopened.get(id)).values.name, String(index));
});

test('stale migration stamps and race winners prevent concurrent publication', async t => {
  const original = await build(t);
  await original.prepare();
  const { record } = await original.create({ code: 'A' });
  const one = await original.next();
  const two = await original.next();
  const old = await one.preview();
  await original.api.update(original.ws, record, { code: 'B' });
  await assert.rejects(old.apply(), stale);
  const left = await one.preview(),
    right = await two.preview();
  const outcomes = await Promise.allSettled([left.apply(), right.apply()]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal((await one.get(record.id)).values.name, 'B');
  await assert.rejects(original.get(record.id), version);
});

test('migration rejects unknown names, duplicate destinations, unsafe type changes and field privilege changes', async t => {
  const original = await build(t);
  await original.prepare();
  const current = await original.next();
  await assert.rejects(current.preview({ fromVersion: 1 }), version);
  await assert.rejects(
    current.preview({
      fromVersion: 1,
      renames: [...renames, { from: 'private', to: 'name' }],
    }),
    { code: 'invalid' }
  );
  await assert.rejects(current.preview({ fromVersion: 2 }), version);
  for (const [key, change] of [
    ['private', { read: 'viewer' }],
    ['private', { kind: 'number' }],
    ['extra', { required: true }],
  ]) {
    const changed = {
      ...target,
      fields: target.fields.map(field =>
        field.key === key ? { ...field, ...change } : field
      ),
    };
    const hostile = await original.next(changed);
    await assert.rejects(hostile.preview(), version);
    assert.equal(hostile.review.log.length, 0);
  }
  const preview = await current.preview();
  assert.equal(preview.total, 0);
  assert.equal(await preview.apply(), 'complete');
});

test('rollback requires the exact previous schema and no intervening edits; schema versions cannot be recycled', async t => {
  const original = await build(t);
  await original.prepare();
  const { record } = await original.create({ code: 'A' });
  const current = await original.next();
  assert.equal(await (await current.preview()).apply(), 'complete');
  assert.equal(await (await original.preview(reverse)).apply(), 'complete');
  const replacement = await original.next({
    ...target,
    fields: target.fields.slice(0, -1),
  });
  await assert.rejects(replacement.preview(), version);
  assert.equal(await (await current.preview()).apply(), 'complete');
  const edit = await current.api.update(
    current.ws,
    await current.get(record.id),
    { extra: 12 }
  );
  assert.equal(edit.status, 'ok');
  await assert.rejects(original.preview(reverse), conflict);
  assert.equal((await current.get(record.id)).values.extra, 12);
});

test('an aborted publication rolls back already scheduled IDB updates before a later retry', async t => {
  const original = await build(t);
  await original.prepare();
  const ids = [];
  for (const code of ['one', 'two', 'three'])
    ids.push((await original.create({ code })).record.id);
  const current = await original.next();
  const preview = await current.preview();
  const put = IDBObjectStore.prototype.put;
  let changed = 0;
  const mocked = t.mock.method(
    IDBObjectStore.prototype,
    'put',
    function (value, key) {
      if (Array.isArray(key) && key[4] === 'row' && ++changed === 2)
        throw new Error('test publication fault');
      return put.apply(this, arguments);
    }
  );
  await assert.rejects(preview.apply());
  assert.equal(changed, 2);
  mocked.mock.restore();
  assert.equal((await original.get(ids[0])).values.code, 'one');
  await assert.rejects(current.get(ids[1]), version);
  const ready = await current.preview();
  assert.equal(ready.completed, 3);
  assert.equal(await ready.apply(), 'complete');
  assert.equal((await current.get(ids[2])).values.name, 'three');
});

test('migration review expires on role loss, cancellation or loss and regrant of records.manage', async t => {
  const original = await build(t);
  await original.prepare();
  const current = await original.next();
  current.review.decide = () => false;
  assert.equal(await (await current.preview()).apply(), 'cancelled');
  const pending = await current.preview();
  await assert.rejects(current.preview(), { code: 'busy' });
  current.grant('records.manage', false);
  current.grant('records.manage', true);
  await assert.rejects(pending.apply(), stale);
  current.review.decide = () => {
    current.host.binding.canManageWorkspace = false;
    return true;
  };
  await assert.rejects((await current.preview()).apply(), denied);
  await original.prepare();
});

test('unpublished files from a previous schema are never adopted across upgrade and rollback', async t => {
  const original = await build(t);
  await original.prepare();
  const id = crypto.randomUUID();
  const file = await original.api.stageAttachment(
    original.ws,
    { type, id, field: 'file' },
    new Blob(['staged'])
  );
  const current = await original.next();
  await (await current.preview()).apply();
  await assert.rejects(
    current.create({ name: 'A', attachment: file }, id),
    denied
  );
  await (await original.preview(reverse)).apply();
  await assert.rejects(original.create({ code: 'A', file }, id), denied);
});

test('cloud migrations consume one lease per volatile page and verify actor and progress before advancing', async t => {
  const current = await build(t, target, { cloud: true });
  const sent = [];
  const enrollmentId = crypto.randomUUID(),
    policyVersion = crypto.randomUUID();
  const ticket = () => ({
    decisionId: crypto.randomUUID(),
    connectionId: 'test',
  });
  let after = ticket(),
    mode = 'ok';
  current.server.realtime.request = async (name, input, options) => {
    const { task, review, ...identity } = input;
    if (name === 'workspace.records.access') {
      return {
        ...identity,
        result: {
          status: 'connected',
          authority: {
            enrollmentId,
            policyVersion,
            leaseId: crypto.randomUUID(),
          },
        },
      };
    }
    // Validation and ordinary publication retain the short deadline. Only
    // publishing a large, fully validated type needs a longer transaction.
    const publishing =
      mode === 'ready' || (mode === 'large' && sent.length === 3);
    const expected = publishing ? 300_000 : 120_000;
    assert.equal(
      options.timeoutMs,
      name.endsWith('.apply') ? expected : 10_000
    );
    sent.push([name, input.authority.leaseId]);
    const response = result => ({
      ...identity,
      result,
      ...(mode === 'account' ? { accountId: 'other' } : {}),
    });
    if (name === 'workspace.records.migration')
      return response({
        status: 'preview',
        completed: mode === 'ready' ? 500000 : mode === 'large' ? 499000 : 50,
        total: mode === 'large' || mode === 'ready' ? 500000 : 63,
        optional: ['extra'],
        review: after,
      });
    if (
      name !== 'workspace.records.migration.apply' ||
      review.decisionId !== after.decisionId
    )
      throw new Error('Unexpected migration request');
    after = ticket();
    if (mode === 'large' || mode === 'ready') {
      return response(
        mode === 'ready' || sent.length === 4
          ? { status: 'complete', completed: 500000, total: 500000 }
          : {
              status: 'validated',
              completed: 499000 + (sent.length - 1) * 500,
              total: 500000,
              review: after,
            }
      );
    }
    return response(
      task.action === 'migration-step' && sent.length === 2
        ? { status: 'validated', completed: 63, total: 63, review: after }
        : { status: 'complete', completed: 63, total: 63 }
    );
  };
  const page = await current.preview();
  assert.equal(page.completed, 50);
  assert.equal(await page.apply(), 'complete');
  assert.deepEqual(
    sent.map(([name]) => name),
    [
      'workspace.records.migration',
      'workspace.records.migration.apply',
      'workspace.records.migration.apply',
    ]
  );
  assert.equal(new Set(sent.map(([, id]) => id)).size, 3);
  mode = 'account';
  await assert.rejects(current.preview(), denied);
  mode = 'ok';
  const wrong = await current.preview();
  await assert.rejects(wrong.apply(), { code: 'unavailable' });
  sent.length = 0;
  mode = 'large';
  const bulk = await current.preview();
  assert.equal(bulk.total, 500000);
  assert.equal(bulk.completed, 499000);
  assert.equal(await bulk.apply(), 'complete');
  assert.equal(new Set(sent.map(([, id]) => id)).size, 4);
  // A new connection can resume at the publication boundary after timeout.
  sent.length = 0;
  mode = 'ready';
  const ready = await current.preview();
  assert.equal(ready.completed, ready.total);
  assert.equal(await ready.apply(), 'complete');
  assert.equal(sent.length, 2);
});

test('rollback rejects reversed field pairs that would swap two values of the same kind', async t => {
  const first = await build(t, {
    type,
    version: 1,
    fields: [
      { key: 'a', kind: 'text' },
      { key: 'b', kind: 'text' },
    ],
  });
  await first.prepare();
  const { record } = await first.create({ a: 'first', b: 'second' });
  const next = await first.next({
    type,
    version: 2,
    fields: [
      { key: 'x', kind: 'text' },
      { key: 'y', kind: 'text' },
    ],
  });
  const preview = await next.preview({
    fromVersion: 1,
    renames: [
      { from: 'a', to: 'x' },
      { from: 'b', to: 'y' },
    ],
  });
  assert.equal(await preview.apply(), 'complete');
  const rollback = renames =>
    first.preview({ direction: 'rollback', fromVersion: 2, renames });
  await assert.rejects(
    rollback([
      { from: 'x', to: 'b' },
      { from: 'y', to: 'a' },
    ]),
    conflict
  );
  const inverse = await rollback([
    { from: 'y', to: 'b' },
    { from: 'x', to: 'a' },
  ]);
  assert.equal(await inverse.apply(), 'complete');
  assert.deepEqual((await first.get(record.id)).values, {
    a: 'first',
    b: 'second',
  });
});

test('migration requires the same hierarchical parent and sort semantics under their mapped keys', async t => {
  const before = {
    type,
    version: 1,
    fields: [
      { key: 'link', kind: 'reference', targetType: type },
      { key: 'position', kind: 'number', required: true },
      { key: 'estimate', kind: 'number', required: true },
    ],
  };
  const schema = {
    ...before,
    hierarchy: { parent: 'link', order: 'position' },
  };
  const moved = {
    type,
    version: 2,
    fields: [
      { key: 'parent', kind: 'reference', targetType: type },
      { key: 'order', kind: 'number', required: true },
      { key: 'estimate', kind: 'number', required: true },
    ],
    hierarchy: { parent: 'parent', order: 'order' },
  };
  const proposal = {
    fromVersion: 1,
    renames: [
      { from: 'link', to: 'parent' },
      { from: 'position', to: 'order' },
    ],
  };
  const ordinary = await build(t, before);
  await ordinary.prepare();
  const incompatible = await ordinary.next(moved);
  await assert.rejects(incompatible.preview(proposal), version);
  const root = await build(t, schema);
  await root.prepare();
  const wrong = await root.next({
    ...moved,
    hierarchy: { parent: 'parent', order: 'estimate' },
  });
  await assert.rejects(wrong.preview(proposal), version);
  const { record } = await root.create({ position: 2, estimate: 4 });
  const current = await root.next(moved);
  assert.equal(await (await current.preview(proposal)).apply(), 'complete');
  assert.deepEqual((await current.get(record.id)).values, {
    order: 2,
    estimate: 4,
  });
});

test('incoming related conditions protect choice keys even when the new release omits the other type', async t => {
  const initial = {
    type,
    version: 1,
    fields: [{ key: 'phase', kind: 'choice', options: ['a', 'b'] }],
  };
  const link = {
    type: 'child',
    version: 1,
    fields: [{ key: 'entry', kind: 'reference', targetType: type }],
    checks: {
      version: 1,
      rules: [
        { kind: 'related', field: 'entry', targetField: 'phase', oneOf: ['a'] },
      ],
    },
  };
  const first = await build(t, initial, { companions: [link] });
  await first.prepare();
  const next = await first.next({
    type,
    version: 2,
    fields: [{ ...initial.fields[0], key: 'state' }],
  });
  const plan = { fromVersion: 1, renames: [{ from: 'phase', to: 'state' }] };
  const held = await next.preview(plan);
  await first.api.prepare(first.ws, 'child');
  await assert.rejects(held.apply(), version);
  await assert.rejects(next.preview(plan), version);
  await first.prepare();
  const safe = await first.next({ ...initial, version: 2 });
  assert.equal(
    await (await safe.preview({ fromVersion: 1 })).apply(),
    'complete'
  );
});
