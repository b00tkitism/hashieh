import assert from 'node:assert/strict';
import { test } from 'node:test';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const granted = [...capabilities, 'records.share'];
const specs = [
  {
    type: 'dataset',
    version: 1,
    fields: [{ key: 'title', kind: 'text', required: true }],
  },
  {
    type: 'sample',
    version: 1,
    fields: [
      {
        key: 'owner',
        kind: 'reference',
        targetType: 'dataset',
        required: true,
      },
      { key: 'asset', kind: 'attachment', required: true },
    ],
    relationships: [
      {
        key: 'refers',
        from: 'record',
        fromType: 'sample',
        to: 'record',
        toType: 'dataset',
        cardinality: 'many-to-many',
      },
    ],
  },
];
const key = type => ({ type, id: crypto.randomUUID() });
const endpoint = row => ({ ...row, kind: 'record' });
const conflict = { code: 'conflict' };
const stale = { code: 'stale' };
async function fixture(t) {
  const parent = key('dataset');
  const child = key('sample');
  const mapped = key('dataset');
  const leaf = key('sample');
  const ids = [
    [parent, mapped],
    [child, leaf],
  ].map(([from, to]) => ({ type: from.type, from: from.id, to: to.id }));
  const source = await archiveFixture(t, { specs, granted });
  const dest = await archiveFixture(t, { specs, granted });
  assert.notEqual(source.ws.id, dest.ws.id);
  const title = 'چشمه';
  const content = 'Synthetic reading — ۳';
  async function create(s, row, values) {
    const result = await s.api.create(s.ws, { ...row, values });
    assert.equal(result.status, 'ok');
    return result.record;
  }
  await create(source, parent, { title });
  const asset = await source.api.stageAttachment(
    source.ws,
    { ...child, field: 'asset' },
    new Blob([content], { type: 'text/plain' })
  );
  await create(source, child, { owner: parent.id, asset });
  const draft = {
    type: 'sample',
    key: 'refers',
    from: endpoint(child),
    to: endpoint(parent),
  };
  const original = await source.api.relationships.link(source.ws, draft);
  assert.equal((await source.api.exportArchive(source.ws)).relationships, 1);
  const [{ blob }] = source.saved;
  const previous = await create(dest, parent, { title: 'Occupied' });
  let next;
  t.mock.method(HTMLInputElement.prototype, 'click', function () {
    assert.equal(this.accept, '.affine-records');
    Object.defineProperty(this, 'files', {
      value: [new File([next], 'synthetic.affine-records')],
    });
    this.onchange?.(new Event('change'));
  });
  const open = (checkpoint, target = dest, input = blob, map = ids) => {
    next = input;
    return target.api.previewImport(target.ws, {
      restore: { ids: map, checkpoint },
    });
  };
  return {
    dest,
    open,
    parent,
    mapped,
    leaf,
    child,
    ids,
    asset,
    content,
    title,
    blob,
    original,
    previous,
  };
}

test('Z21 remaps both linked types, reconciles lost row and link replies and preserves the occupied key', async t => {
  const {
    dest,
    open,
    parent,
    mapped,
    leaf,
    asset,
    content,
    title,
    previous,
    original,
  } = await fixture(t);
  const { api, ws } = dest;
  let p = await open();
  assert.equal(p.summary.files, 1);
  assert.equal(p.summary.records, 2);
  assert.equal(p.summary.relationships, 1);
  await assert.rejects(p.restoreRelationships(), stale);
  await assert.rejects(p.page({ offset: 1 }), stale);
  const first = await p.page({ first: 1 });
  assert.equal(first.items[0].id, mapped.id);
  assert.equal((await first.apply()).items[0].status, 'saved');
  const mark = JSON.parse(JSON.stringify(p.checkpoint()));
  assert.equal(mark.offset, 1);
  assert.deepEqual(Object.keys(mark).sort(), [
    'fingerprint',
    'links',
    'offset',
    'version',
  ]);
  p.dispose();
  p = await open(mark);
  const second = await p.page();
  assert.equal(second.items[0].id, leaf.id);
  const attempted = JSON.parse(JSON.stringify(p.checkpoint()));
  assert.equal(attempted.pending, 2);
  assert.equal((await second.apply()).items[0].status, 'saved');
  p.dispose();
  // Simulate process loss after a committed upload, before persisting its receipt.
  p = await open(attempted);
  const retry = await p.page();
  assert.deepEqual(retry.skipped, [leaf]);
  assert.deepEqual((await retry.apply()).items, []);
  const rows = p.checkpoint();
  assert.equal(rows.offset, 2);
  assert.equal((await p.restoreRelationships()).completed, 1);
  p.dispose();
  p = await open(rows);
  const replay = await p.restoreRelationships();
  assert.equal(replay.completed, 1);
  assert.equal(p.checkpoint().links, 1);
  p.dispose();
  const links = await api.relationships.list(ws, {
    type: 'sample',
    key: 'refers',
    endpoint: endpoint(leaf),
    side: 'from',
  });
  assert.equal(links.length, 1);
  assert.notEqual(links[0].id, original.id);
  assert.deepEqual(links[0].to, endpoint(mapped));
  assert.equal((await api.get(ws, parent)).version, previous.version);
  assert.equal((await api.get(ws, mapped)).values.title, title);
  const saved = await api.get(ws, leaf);
  assert.equal(saved.values.owner, mapped.id);
  assert.notEqual(saved.values.asset, asset);
  assert.equal(
    await (
      await api.readAttachment(ws, {
        ...leaf,
        field: 'asset',
        file: saved.values.asset,
      })
    ).text(),
    content
  );
  assert.equal((await api.query(ws, 'dataset', {})).items.length, 2);
  assert.equal((await api.query(ws, 'sample', {})).items.length, 1);
  assert.deepEqual(
    dest.review.log.map(item => item.kind),
    ['record-bulk', 'record-import-files', 'record-bulk', 'record-edge']
  );
});

test('Z21 rejects missing dependencies, corrupt bytes, remapped checkpoints and revoked or stale rows', async t => {
  const { open, dest, mapped, blob, ids, content } = await fixture(t);
  const p = await open();
  const first = await p.page();
  assert.equal((await first.apply()).status, 'finished');
  const mark = p.checkpoint();
  p.dispose();
  const incomplete = await archiveFixture(t, {
    specs: specs.slice(0, 1),
    granted,
  });
  await assert.rejects(open(undefined, incomplete), { code: 'version' });
  const data = new Uint8Array(await blob.arrayBuffer());
  const offset = Buffer.from(data).indexOf(Buffer.from(content));
  assert(offset > 0);
  data[offset] ^= 1;
  await assert.rejects(open(mark, dest, new Blob([data])), { code: 'invalid' });
  await assert.rejects(open(mark, dest, blob, []), stale);
  await assert.rejects(
    open(mark, await archiveFixture(t, { specs, granted })),
    stale
  );
  await assert.rejects(open(undefined, dest, blob, [ids[0], ids[0]]), {
    code: 'invalid',
  });
  const live = await open(mark);
  const pending = await live.page();
  dest.host.grants.set(dest.entry, ['records.files.write'], false);
  await assert.rejects(pending.apply());
  await assert.rejects(open(mark), { code: 'permission_denied' });
  dest.host.grants.set(dest.entry, ['records.files.write'], true);
  const current = await dest.api.get(dest.ws, mapped);
  assert.equal(
    (await dest.api.update(dest.ws, current, { title: 'Intervening edit' }))
      .status,
    'ok'
  );
  await assert.rejects(open(mark), conflict);
  assert.deepEqual(
    dest.review.log.map(item => item.kind),
    ['record-bulk']
  );
});

test('Z21 a lost recovery grant closes the preview even after immediate regrant', async t => {
  const { dest, open } = await fixture(t);
  for (const permission of ['records.files.read', 'records.share']) {
    const preview = await open();
    const page = await preview.page({ first: 1 });
    dest.host.grants.set(dest.entry, [permission], false);
    dest.host.grants.set(dest.entry, [permission], true);
    await assert.rejects(page.apply());
    assert.throws(() => preview.checkpoint());
  }
  assert.equal(dest.review.log.length, 0);
});

test('Z21 cancellation and an altered offset cannot advance a restore or reassign a missing source key', async t => {
  const { dest, open, ids, blob } = await fixture(t);
  const p = await open();
  const start = p.checkpoint();
  dest.review.decide = () => false;
  assert.equal((await (await p.page()).apply()).status, 'cancelled');
  assert.deepEqual(p.checkpoint(), start);
  p.dispose();
  await assert.rejects(open({ ...start, offset: 1 }), stale);
  await assert.rejects(open({ ...start, links: 1 }), stale);
  await assert.rejects(
    open(undefined, dest, blob, [{ ...ids[0], from: crypto.randomUUID() }]),
    { code: 'invalid' }
  );
  await assert.rejects(
    open(undefined, dest, blob, []).then(async preview => {
      try {
        await preview.page();
      } finally {
        preview.dispose();
      }
    }),
    conflict
  );
  assert.equal(dest.review.log.length, 1);
});

test('Z21 optional cycles can resume between reference edits without changing a finished row twice', async t => {
  const specs = [
    {
      type: 'entry',
      version: 1,
      fields: [
        { key: 'name', kind: 'text' },
        { key: 'peer', kind: 'reference', targetType: 'entry' },
      ],
    },
  ];
  const s = await archiveFixture(t, { specs });
  const first = (await s.create({})).record;
  const second = key('entry');
  const moved = key('entry');
  assert.equal(
    (
      await s.api.create(s.ws, {
        ...second,
        values: { name: 'Second', peer: first.id },
      })
    ).status,
    'ok'
  );
  assert.equal(
    (await s.api.update(s.ws, first, { peer: second.id })).status,
    'ok'
  );
  await s.api.exportArchive(s.ws);
  const dest = await archiveFixture(t, { specs });
  t.mock.method(HTMLInputElement.prototype, 'click', function () {
    Object.defineProperty(this, 'files', {
      value: [new File([s.saved[0].blob], 'cycle.affine-records')],
    });
    this.onchange?.(new Event('change'));
  });
  const open = checkpoint =>
    dest.api.previewImport(dest.ws, {
      restore: {
        ids: [{ type: 'entry', from: first.id, to: moved.id }],
        checkpoint,
      },
    });
  let p = await open();
  assert.equal(p.referenceUpdates, 2);
  assert.equal((await (await p.page()).apply()).status, 'finished');
  const before = p.checkpoint();
  assert.equal(before.offset, 2);
  const one = await p.page({ first: 1 });
  assert.equal(one.stage, 'references');
  assert.equal((await one.apply()).status, 'finished');
  const edited = await dest.api.get(dest.ws, {
    type: 'entry',
    id: one.items[0].id,
  });
  p.dispose();
  p = await open(before);
  const resume = await p.page();
  assert.equal(resume.items.length, 1);
  assert.deepEqual(resume.skipped, [{ type: 'entry', id: edited.id }]);
  assert.equal((await resume.apply()).status, 'finished');
  assert.equal((await dest.api.get(dest.ws, edited)).version, edited.version);
  assert.equal((await dest.api.get(dest.ws, moved)).values.peer, second.id);
  assert.equal((await dest.api.get(dest.ws, second)).values.peer, moved.id);
  assert.equal(p.checkpoint().offset, 4);
  p.dispose();
});

test('Z21 a checkpoint without a reviewed pending page cannot adopt a matching collision', async t => {
  const { dest, open, mapped, title } = await fixture(t);
  const p = await open();
  const start = p.checkpoint();
  p.dispose();
  const existing = await dest.api.create(dest.ws, {
    ...mapped,
    values: { title },
  });
  assert.equal(existing.status, 'ok');
  const retry = await open(start);
  try {
    await assert.rejects(retry.page(), conflict);
    assert.deepEqual(dest.review.log, []);
    assert.equal(
      (await dest.api.get(dest.ws, mapped)).version,
      existing.record.version
    );
  } finally {
    retry.dispose();
  }
});

test('Z21 a declined row cannot publish a staged file and resuming creates one live attachment', async t => {
  const { dest, open, leaf, content } = await fixture(t);
  const p = await open();
  assert.equal((await (await p.page()).apply()).status, 'finished');
  const second = await p.page();
  const mark = p.checkpoint();
  dest.review.decide = proposal => proposal.kind === 'record-import-files';
  assert.equal((await second.apply()).status, 'cancelled');
  assert.equal(p.checkpoint().offset, 1);
  p.dispose();
  await assert.rejects(dest.api.get(dest.ws, leaf), { code: 'not_found' });
  assert.equal((await dest.api.query(dest.ws, 'sample')).items.length, 0);
  assert.deepEqual(
    dest.review.log.map(item => item.kind),
    ['record-bulk', 'record-import-files', 'record-bulk']
  );
  dest.review.decide = () => true;
  const again = await open(mark);
  assert.equal((await (await again.page()).apply()).items[0].status, 'saved');
  again.dispose();
  assert.equal((await dest.api.query(dest.ws, 'sample')).items.length, 1);
  const saved = await dest.api.get(dest.ws, leaf);
  const restored = await dest.api.readAttachment(dest.ws, {
    ...leaf,
    field: 'asset',
    file: saved.values.asset,
  });
  assert.equal(await restored.text(), content);
});
