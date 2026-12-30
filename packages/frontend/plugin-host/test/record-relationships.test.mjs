import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import {
  archiveFixture,
  capabilities,
  source,
} from './record-archives-fixture.mjs';

const stale = { code: 'stale' },
  conflict = { code: 'conflict' },
  invalid = { code: 'invalid' },
  denied = { code: 'permission_denied' };
const granted = [
  ...capabilities,
  'records.delete',
  'records.share',
  'notes.read',
  'notes.export',
  'docs.delete',
  'workspace.write',
];
const type = 'entry';
const spec = {
  ...source,
  relationships: [
    {
      key: 'owns',
      from: 'record',
      fromType: type,
      to: 'record',
      toType: type,
      cardinality: 'one-to-many',
    },
    {
      key: 'pairs',
      from: 'record',
      fromType: type,
      to: 'record',
      toType: type,
      cardinality: 'many-to-many',
    },
    {
      key: 'mentions',
      from: 'record',
      fromType: type,
      to: 'note',
      cardinality: 'many-to-many',
    },
    { key: 'cites', from: 'note', to: 'block', cardinality: 'many-to-many' },
  ],
};
const record = id => ({ kind: 'record', type, id });
const note = docId => ({ kind: 'note', docId });
async function setup(t, options = {}) {
  const s = await archiveFixture(t, { granted, specs: [spec], ...options });
  const { api, ws } = s;
  const edges = api.relationships;
  const rows = [];
  for (const name of ['One', 'Two', 'Three']) {
    const id = crypto.randomUUID();
    if (!options.cloud)
      rows.push((await api.create(ws, { type, id, values: { name } })).record);
    else rows.push({ type, id });
  }
  const [a, b, c] = rows.map(r => record(r.id));
  const draft = { type, key: 'owns', from: a, to: b };
  const link = (value = draft, opts) => edges.link(ws, value, opts);
  const unlink = (edge, opts) => edges.unlink(ws, edge, opts);
  const list = (value = draft, side = 'from') =>
    edges.list(ws, { type, key: value.key, endpoint: value[side], side });
  return { ...s, edges, rows, a, b, c, draft, link, unlink, list };
}
async function native(s) {
  const make = title =>
    s.ctx.docs.create(s.ws, {
      title: 'Page for ' + title,
      blocks: [{ flavour: 'affine:paragraph', text: title }],
    });
  const first = await make('Native relationship owner');
  const docId = await make('Native block');
  const blockId = (await s.ctx.docs.readBlocks(s.ws, docId)).find(
    row => row.flavour === 'affine:paragraph' && row.text === 'Native block'
  ).id;
  const blocks = s.workspace.docCollection.docs
    .get(docId)
    .spaceDoc.getMap('blocks');
  return {
    blocks,
    draft: {
      type,
      key: 'cites',
      from: note(first),
      to: { kind: 'block', docId, blockId },
    },
  };
}

test('direct and inverse typed links preserve cardinality, require exact IDs and protect both endpoint records', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('record-relationships'));
  const edge = await s.link();
  assert.equal(edge.workspaceId, s.ws.id);
  assert.equal(edge.extensionId, s.entry.manifest.id);
  assert.deepEqual(edge.missing, []);
  assert.deepEqual(await s.list(), [edge]);
  assert.deepEqual(await s.list(undefined, 'to'), [edge]);
  assert.equal(s.review.log[0].kind, 'record-edge');
  await assert.rejects(s.link(), conflict);
  await assert.rejects(s.link({ ...s.draft, from: s.c }), conflict);
  await assert.rejects(s.api.remove(s.ws, s.rows[0]), conflict);
  await assert.rejects(s.api.remove(s.ws, s.rows[1]), conflict);
  assert.equal(await s.unlink(edge), 'removed');
  const next = await s.link();
  assert.notEqual(next.id, edge.id);
  await assert.rejects(s.unlink(edge), stale);
  assert.deepEqual(await s.list(), [next]);
  await s.unlink(next);
  assert.equal(await s.api.remove(s.ws, s.rows[1]), 'removed');
  await assert.rejects(s.link(), { code: 'not_found' });
});

test('many-to-many inverse lookup excludes other declarations and rejects aliased or undeclared endpoints', async t => {
  const s = await setup(t);
  const pairs = { ...s.draft, key: 'pairs' };
  const first = await s.link(pairs),
    second = await s.link({ ...pairs, from: s.c });
  assert.deepEqual(
    new Set((await s.list(pairs, 'to')).map(r => r.id)),
    new Set([first.id, second.id])
  );
  assert.deepEqual(await s.list(), []);
  const start = s.review.log.length;
  for (const value of [
    { ...pairs, to: s.a },
    { ...pairs, key: 'undeclared' },
    { ...pairs, to: { ...s.b, type: 'other' } },
    { ...pairs, to: { ...s.b, workspaceId: s.ws.id } },
    { ...pairs, key: 'mentions', to: note(s.ws.id) },
  ])
    await assert.rejects(s.link(value), invalid);
  await assert.rejects(s.list({ ...pairs, to: note('note') }, 'to'), invalid);
  await assert.rejects(s.unlink({ ...first, workspaceId: 'other' }), invalid);
  await assert.rejects(s.unlink({ ...first, extensionId: 'other' }), invalid);
  assert.equal(s.review.log.length, start);
});

test('cancellation, grant loss, and deleted endpoints never commit a held review', async t => {
  const s = await setup(t);
  s.review.decide = () => false;
  assert.equal(await s.link(), 'cancelled');
  assert.deepEqual(await s.list(), []);
  s.review.decide = () => {
    s.host.grants.set(s.entry, ['records.share'], false);
    s.host.grants.set(s.entry, ['records.share'], true);
    return true;
  };
  await assert.rejects(s.link());
  assert.deepEqual(await s.list(), []);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(s.link(undefined, { signal: controller.signal }), {
    name: 'AbortError',
  });
  s.review.decide = () => true;
  s.host.grants.set(s.entry, ['records.share'], false);
  await assert.rejects(s.link(), denied);
  s.host.grants.set(s.entry, ['records.share'], true);
  const link = await s.link();
  s.host.grants.set(s.entry, ['records.share'], false);
  assert.equal(await s.unlink(link), 'removed');
});

test('note and block links stay private, expose missing anchors on readable notes and allow removing a broken link', async t => {
  const s = await setup(t);
  const { draft, blocks } = await native(s);
  const edge = await s.link(draft);
  assert.deepEqual(await s.list(draft, 'to'), [edge]);
  s.host.grants.set(s.entry, ['notes.read'], false);
  await assert.rejects(s.list(draft), denied);
  s.host.grants.set(s.entry, ['notes.read'], true);
  blocks.delete(draft.to.blockId);
  assert.deepEqual(await s.list(draft), [{ ...edge, missing: ['to'] }]);
  await assert.rejects(s.api.exportArchive(s.ws));
  assert.equal(s.saved.length, 0);
  assert.equal(await s.unlink(edge), 'removed');
  await assert.rejects(s.link(draft), { code: 'not_found' });
});

test('native block deletion during a held review cancels a stale link', async t => {
  const s = await setup(t);
  const { draft, blocks } = await native(s);
  s.review.decide = () => {
    blocks.delete(draft.to.blockId);
    return true;
  };
  await assert.rejects(s.link(draft));
  assert.deepEqual(await s.list(draft), []);
});

function choose(t) {
  let next;
  t.mock.method(HTMLInputElement.prototype, 'click', function () {
    assert.equal(this.accept, '.affine-records');
    Object.defineProperty(this, 'files', {
      value: [new File([next], 'synthetic.affine-records')],
    });
    this.onchange?.(new Event('change'));
  });
  return (s, blob, input) => {
    next = blob;
    return s.api.previewImport(s.ws, input);
  };
}

test('archive round-trip retains links with fresh IDs, revalidates native targets and requires a separate scoped review', async t => {
  const s = await setup(t);
  const { draft } = await native(s);
  const initial = [await s.link(), await s.link(draft)];
  const result = await s.api.exportArchive(s.ws);
  assert.equal(result.relationships, 2);
  assert.equal(s.review.log.at(-1).relationships, 2);
  assert(!(await s.saved[0].blob.text()).includes(initial[0].id));
  for (const edge of initial) await s.unlink(edge);
  const select = choose(t);
  const strict = await select(s, s.saved[0].blob);
  await assert.rejects(strict.restoreRelationships(), conflict);
  strict.dispose();
  const preview = await select(s, s.saved[0].blob, { duplicates: 'skip' });
  assert.equal(preview.summary.relationships, 2);
  s.review.decide = () => false;
  assert.deepEqual(await preview.restoreRelationships(), {
    status: 'cancelled',
    completed: 0,
    next: 0,
  });
  assert.deepEqual(await s.list(draft), []);
  s.review.decide = () => true;
  assert.deepEqual(await preview.restoreRelationships(), {
    status: 'saved',
    completed: 2,
  });
  assert.equal(s.review.log.at(-1).kind, 'record-edge');
  assert.equal(s.review.log.at(-1).changes.length, 2);
  for (const old of initial) {
    const [restored] = await s.list(old);
    assert.notEqual(restored.id, old.id);
    assert.deepEqual({ ...restored, id: old.id }, old);
  }
  await assert.rejects(preview.restoreRelationships(), conflict);
  preview.dispose();
  await assert.rejects(preview.restoreRelationships(), stale);
});

test('record-only archive links can restore into a different workspace after preserving record IDs', async t => {
  const s = await setup(t);
  const original = await s.link();
  await s.api.exportArchive(s.ws);
  const destination = await archiveFixture(t, {
    specs: [spec],
    granted,
    name: 'archive-destination',
  });
  assert.notEqual(destination.ws.id, s.ws.id);
  const select = choose(t);
  const preview = await select(destination, s.saved[0].blob);
  await assert.rejects(preview.restoreRelationships(), conflict);
  const page = await preview.page();
  const result = await page.apply();
  assert.equal(result.status, 'finished');
  result.dispose();
  assert.deepEqual(await preview.restoreRelationships(), {
    status: 'saved',
    completed: 1,
  });
  preview.dispose();
  const list = await destination.api.relationships.list(destination.ws, {
    type,
    key: 'owns',
    side: 'from',
    endpoint: s.a,
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].workspaceId, destination.ws.id);
  assert.notEqual(list[0].id, original.id);
  assert.deepEqual(list[0].to, s.b);
});

test('native targets never auto-bind to a different workspace on import, or export after a grant cycle', async t => {
  const s = await setup(t);
  const { draft } = await native(s);
  await s.link(draft);
  s.review.decide = () => {
    s.host.grants.set(s.entry, ['notes.export'], false);
    s.host.grants.set(s.entry, ['notes.export'], true);
    return true;
  };
  await assert.rejects(s.api.exportArchive(s.ws));
  assert.equal(s.saved.length, 0);
  s.review.decide = () => true;
  await s.api.exportArchive(s.ws);
  const select = choose(t);
  const destination = await archiveFixture(t, {
    specs: [spec],
    granted,
    name: 'native-destination',
  });
  assert.notEqual(destination.ws.id, s.ws.id);
  await assert.rejects(select(destination, s.saved[0].blob), invalid);
  assert.equal(destination.review.log.length, 0);
});

async function connected(t) {
  const s = await setup(t, { cloud: true });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const authority = {
    enrollmentId: crypto.randomUUID(),
    policyVersion: crypto.randomUUID(),
  };
  const review = { decisionId: crypto.randomUUID(), connectionId: 'test' };
  const state = { changes: [], rows: [], authority };
  s.server.realtime.request = async (name, input) => {
    const { task, review: actual, ...scope } = input;
    if (name === 'workspace.records.access') {
      assert.equal(task.action, 'connect');
      return {
        ...scope,
        result: {
          status: 'connected',
          authority: { ...authority, leaseId: crypto.randomUUID() },
        },
      };
    }
    if (name === 'workspace.records.edges.apply') {
      assert.deepEqual(actual, review);
      assert.equal(task.action, 'commit');
      state.changes.push(...task.changes);
      const edges = task.changes.map(c => ({
        id: crypto.randomUUID(),
        ...c.value,
      }));
      state.rows = edges;
      return { ...scope, result: { status: 'applied', edges } };
    }
    assert.equal(name, 'workspace.records.edges');
    return {
      ...scope,
      ...state.override,
      result:
        task.action === 'plan'
          ? { status: 'review', validFor: 60000, review }
          : { status: 'edges', edges: state.rows },
    };
  };
  return { ...s, state };
}
test('cloud links renew enrollment after review and bind every reply to the requested endpoints, workspace and account', async t => {
  const s = await connected(t);
  const saved = await s.link();
  assert.equal(s.state.changes.length, 1);
  assert.deepEqual(await s.list(), [saved]);
  s.state.override = { workspaceId: 'other' };
  await assert.rejects(s.list());
  s.state.override = { accountId: 'other' };
  await assert.rejects(s.list());
  s.state.override = {};
  s.state.rows[0].from = s.c;
  await assert.rejects(s.list());
  s.review.decide = () => {
    s.state.authority.policyVersion = crypto.randomUUID();
    return true;
  };
  await assert.rejects(s.link(), stale);
  assert.equal(s.state.changes.length, 1);
});
test('archive dispatch keeps native guards on the first owner while the last owner renews its approval', async t => {
  const second = {
    ...spec,
    type: 'second',
    relationships: spec.relationships.filter(r => r.key === 'cites'),
  };
  const s = await setup(t, { specs: [spec, second] });
  const a = await native(s),
    b = await native(s);
  await s.link(a.draft);
  await s.link({ ...b.draft, type: 'second' });
  let approved = false,
    edited = false;
  s.review.decide = () => {
    approved = true;
    return true;
  };
  const getAll = IDBObjectStore.prototype.getAll;
  t.mock.method(IDBObjectStore.prototype, 'getAll', function (...args) {
    const request = getAll.apply(this, args);
    const prefix = args[0]?.lower;
    if (
      approved &&
      !edited &&
      prefix?.[3] === 'second' &&
      prefix[4] === 'edges'
    ) {
      edited = true;
      a.blocks.delete(a.draft.to.blockId);
    }
    return request;
  });
  await assert.rejects(s.api.exportArchive(s.ws));
  assert(edited);
  assert.equal(s.saved.length, 0);
});
test('cleanup reviews only links to permanently deleted notes, leaving trash and surviving records intact', async t => {
  const s = await setup(t);
  const draft = {
    ...s.draft,
    key: 'mentions',
    to: note(await s.ctx.docs.create(s.ws, { title: 'Orphan test' })),
  };
  await s.link(draft);
  const id = draft.to.docId;
  const clean = () => s.edges.removeMissing(s.ws, type);
  assert.equal(await clean(), 0);
  await s.ctx.docs.trash(s.ws, id);
  assert.equal(await clean(), 0);
  await s.ctx.docs.restore(s.ws, id);
  assert.equal((await s.list(draft)).length, 1);
  await s.ctx.docs.trash(s.ws, id);
  assert.equal(await s.ctx.docs.requestPermanentDeletion(s.ws, id), 'deleted');
  s.review.decide = () => false;
  assert.equal(await clean(), 'cancelled');
  assert.equal(s.review.log.at(-1).cleanup, 1);
  assert(!JSON.stringify(s.review.log.at(-1)).includes(id));
  await assert.rejects(s.api.remove(s.ws, s.rows[0]), conflict);
  s.review.decide = () => true;
  assert.equal(await clean(), 1);
  assert.equal(await clean(), 0);
  assert.deepEqual(await s.list(draft), []);
  assert.equal(await s.api.remove(s.ws, s.rows[0]), 'removed');
  assert.equal((await s.api.exportArchive(s.ws)).status, 'saved');
});
