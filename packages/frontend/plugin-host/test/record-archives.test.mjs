import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture } from './record-archives-fixture.mjs';

const stale = { code: 'stale' };

test('a complete archive includes only approved records, their references and live files', async t => {
  const s = await archiveFixture(t);
  const orphan = await s.stage(new Blob(['unattached']));
  const asset = await s.stage();
  const { record } = await s.create({ asset });
  const progress = [];
  const result = await s.api.exportArchive(s.ws, {
    onProgress: p => progress.push(p),
  });
  assert.deepEqual(result, {
    status: 'saved',
    warnings: [],
    records: 1,
    files: 1,
    types: ['entry'],
    bytes: s.saved[0].blob.size,
  });
  assert.deepEqual(progress, [
    { stage: 'export', type: 'entry', completed: 1, total: 1 },
  ]);
  const text = await s.saved[0].blob.text();
  assert.match(text, /^AFFINE-EXTENSION-RECORDS\/1\n/);
  assert.ok(
    text.includes(asset) && text.includes(record.id) && text.includes('کتاب')
  );
  assert.ok(
    !text.includes(orphan) &&
      !text.includes('unattached') &&
      !text.includes(record.version)
  );
  assert.equal(s.review.log.length, 1);
  assert.equal(s.review.log[0].kind, 'record-archive');
  assert.equal(s.review.log[0].bytes, result.bytes);
  assert.equal(s.review.log[0].workspace.id, s.ws.id);
  assert.equal(s.review.log[0].records, 1);
  assert.match(s.saved[0].name, /\.affine-records$/);
});

test('export rechecks the full snapshot after approval, stops on cancellation and never downloads a partial page', async t => {
  const s = await archiveFixture(t);
  const { record } = await s.create({});
  s.review.decide = async () => {
    assert.equal(
      (await s.api.update(s.ws, record, { name: 'Updated' })).status,
      'ok'
    );
    return true;
  };
  await assert.rejects(s.api.exportArchive(s.ws), stale);
  assert.equal(s.saved.length, 0);
  s.review.decide = () => false;
  assert.equal((await s.api.exportArchive(s.ws)).status, 'cancelled');
  assert.equal(s.saved.length, 0);
  const stop = new AbortController();
  await assert.rejects(
    s.api.exportArchive(s.ws, {
      signal: stop.signal,
      onProgress: () => stop.abort(),
    }),
    { name: 'AbortError' }
  );
  assert.equal(s.review.log.length, 2);
  assert.equal(s.saved.length, 0);
});

test('losing then regaining export authority during the review invalidates it permanently', async t => {
  const s = await archiveFixture(t);
  await s.create({});
  s.review.decide = () => {
    s.host.grants.set(s.entry, ['records.export'], false);
    s.host.grants.set(s.entry, ['records.export'], true);
    return true;
  };
  await assert.rejects(s.api.exportArchive(s.ws));
  assert.equal(s.saved.length, 0);
  s.review.decide = () => true;
  s.host.binding.canWriteWorkspace = false;
  assert.equal((await s.api.exportArchive(s.ws)).status, 'saved');
});

test('archive reads every cursor and reports sizes per type', async t => {
  const s = await archiveFixture(t);
  for (let i = 0; i < 53; i++) {
    const outcome = await s.api.create(s.ws, {
      type: 'entry',
      id: crypto.randomUUID(),
      values: { name: String(i) },
    });
    assert.equal(outcome.status, 'ok');
  }
  const pages = [];
  const result = await s.api.exportArchive(s.ws, {
    onProgress: ({ completed }) => pages.push(completed),
  });
  assert.equal(result.records, 53);
  assert.deepEqual(pages, [50, 53]);
});

function picker(t) {
  const queue = [];
  t.mock.method(HTMLInputElement.prototype, 'click', function () {
    assert.equal(this.type, 'file');
    assert.equal(this.accept, '.affine-records');
    const blob = queue.shift();
    if (!blob) return this.oncancel?.(new Event('cancel'));
    Object.defineProperty(this, 'files', {
      value: [new File([blob], 'test.affine-records')],
    });
    this.onchange?.(new Event('change'));
  });
  return (s, blob, input) => {
    if (blob) queue.push(blob);
    return s.api.previewImport(s.ws, input);
  };
}

test('verification is dry, explicit duplicate handling, field remapping, and reviewed file restore preserve stable row IDs', async t => {
  const s = await archiveFixture(t);
  const select = picker(t);
  const asset = await s.stage();
  const { record } = await s.create({ asset, size: 8 });
  await s.api.exportArchive(s.ws);
  const [{ blob }] = s.saved;
  assert.equal(await select(s), 'cancelled');
  const duplicate = await select(s, blob);
  await assert.rejects(duplicate.page(), { code: 'conflict' });
  duplicate.dispose();
  const skip = await select(s, blob, { duplicates: 'skip' });
  const skipped = await skip.page();
  assert.deepEqual(skipped.skipped, [s.key]);
  assert.deepEqual(skipped.items, []);
  assert.equal((await skipped.apply()).status, 'finished');
  skip.dispose();
  assert.equal(s.review.log.length, 1);
  const latest = await s.api.update(s.ws, record, {
    asset: null,
    size: 10,
    name: 'Changed',
  });
  const progress = [];
  const preview = await select(s, blob, {
    duplicates: 'merge',
    fields: [
      { type: 'entry', from: 'asset', to: 'file' },
      { type: 'entry', from: 'file', to: 'asset' },
    ],
    onProgress: ({ stage }) => progress.push(stage),
  });
  assert.equal(preview.summary.records, 1);
  assert.equal(preview.summary.files, 1);
  assert.equal(preview.formatVersion, 1);
  assert.ok(progress.includes('verify'));
  const page = await preview.page({ first: 1, offset: 0 });
  assert.equal(page.items[0].status, 'ready');
  assert.deepEqual(page.items[0].fields.sort(), ['file', 'name', 'size']);
  assert.equal(s.review.log.length, 1);
  assert.equal((await s.api.get(s.ws, s.key)).version, latest.record.version);
  const result = await page.apply();
  assert.equal(result.status, 'finished');
  assert.equal(result.items[0].status, 'saved');
  assert.deepEqual(
    s.review.log.map(item => item.kind),
    ['record-archive', 'record-import-files', 'record-bulk']
  );
  const restored = await s.api.get(s.ws, s.key);
  assert.equal(restored.id, record.id);
  assert.equal(restored.values.name, record.values.name);
  assert.equal(restored.values.size, 8);
  assert.equal(restored.values.asset, undefined);
  assert.ok(restored.values.file);
  assert.notEqual(restored.values.file, asset);
  const file = await s.api.readAttachment(s.ws, {
    ...s.key,
    field: 'file',
    file: restored.values.file,
  });
  assert.equal(await file.text(), 'کتاب');
  await assert.rejects(page.apply(), stale);
  preview.dispose();
  await assert.rejects(preview.page(), stale);
  assert.equal((await result.undo()).status, 'finished');
  assert.equal((await s.api.get(s.ws, s.key)).values.file, undefined);
});

test('attachment and row decisions are independent and a stale proposed row cannot receive a file', async t => {
  const s = await archiveFixture(t);
  const select = picker(t);
  const { record } = await s.create({ asset: await s.stage() });
  await s.api.exportArchive(s.ws);
  const latest = await s.api.update(s.ws, record, { asset: null, name: 'Now' });
  for (const kind of ['record-import-files', 'record-bulk']) {
    const preview = await select(s, s.saved[0].blob, { duplicates: 'merge' });
    const page = await preview.page();
    s.review.decide = proposal => proposal.kind !== kind;
    assert.equal((await page.apply()).status, 'cancelled');
    preview.dispose();
    assert.equal((await s.api.get(s.ws, s.key)).version, latest.record.version);
  }
  const preview = await select(s, s.saved[0].blob, { duplicates: 'merge' });
  s.review.decide = async proposal => {
    assert.equal(proposal.kind, 'record-import-files');
    await s.api.update(s.ws, latest.record, { name: 'Elsewhere' });
    return true;
  };
  await assert.rejects((await preview.page()).apply(), stale);
  assert.equal((await s.api.get(s.ws, s.key)).values.name, 'Elsewhere');
  preview.dispose();
});

test('a replaced page cannot run, a lost write grant expires the archive, and interruption ends the chooser', async t => {
  const s = await archiveFixture(t);
  const select = picker(t);
  await s.create({});
  await s.api.create(s.ws, {
    type: 'entry',
    id: crypto.randomUUID(),
    values: { name: 'Second' },
  });
  await s.api.exportArchive(s.ws);
  const { blob } = s.saved[0];
  const preview = await select(s, blob, { duplicates: 'merge' });
  const first = await preview.page({ first: 1 });
  assert.equal(first.next, 1);
  const next = await preview.page({ offset: first.next });
  assert.equal(next.next, undefined);
  await assert.rejects(first.apply(), stale);
  s.host.grants.set(s.entry, ['records.write'], false);
  s.host.grants.set(s.entry, ['records.write'], true);
  await assert.rejects(next.apply(), stale);
  await assert.rejects(preview.page(), stale);
  const stop = new AbortController();
  await assert.rejects(
    select(s, blob, { signal: stop.signal, onProgress: () => stop.abort() }),
    { name: 'AbortError' }
  );
  assert.equal(document.querySelector('input[type=file]'), null);
});

test('rejects corrupt chunks, truncated or appended files, and incompatible field mappings before any review', async t => {
  const s = await archiveFixture(t);
  const select = picker(t);
  await s.create({ asset: await s.stage() });
  await s.api.exportArchive(s.ws);
  const { blob } = s.saved[0];
  const bytes = new Uint8Array(await blob.arrayBuffer());
  bytes[bytes.length - 1] ^= 1;
  for (const malformed of [
    new Blob([bytes]),
    blob.slice(0, -1),
    new Blob([blob, 'trailing']),
    new Blob(['{}']),
  ])
    await assert.rejects(select(s, malformed), { code: 'invalid' });
  for (const [from, to] of [
    ['name', 'size'],
    ['asset', 'file'],
    ['missing', 'name'],
  ]) {
    const fields = [{ type: 'entry', from, to }];
    await assert.rejects(select(s, blob, { fields }), { code: 'version' });
  }
  assert.equal(s.review.log.length, 1);
});

test('all-optional record rows remain portable even without a single stored cell', async t => {
  const spec = {
    type: 'entry',
    version: 1,
    fields: [{ key: 'name', kind: 'text' }],
  };
  const s = await archiveFixture(t, { specs: [spec] });
  const record = { ...s.key, values: {} };
  const preview = await s.api.previewBulk(s.ws, [
    { action: 'create', ...record },
  ]);
  assert.equal(preview.items[0].status, 'ready');
  assert.equal((await preview.apply()).status, 'finished');
  await s.api.exportArchive(s.ws);
  const select = picker(t);
  const copy = await select(s, s.saved[0].blob, { duplicates: 'merge' });
  const page = await copy.page();
  assert.deepEqual(page.skipped, [s.key]);
  copy.dispose();
});

test('restoring into a fresh workspace preserves stable links and publishes attachments only after their targets', async t => {
  const spec = {
    type: 'entry',
    version: 1,
    fields: [
      { key: 'name', kind: 'text', required: true },
      { key: 'asset', kind: 'attachment' },
      { key: 'parent', kind: 'reference', targetType: 'entry' },
    ],
  };
  const s = await archiveFixture(t, { specs: [spec] });
  const parent = { type: 'entry', id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' };
  const created = await s.api.create(s.ws, {
    ...parent,
    values: { name: 'parent' },
  });
  assert.equal(created.status, 'ok');
  const asset = await s.stage();
  assert.equal((await s.create({ asset, parent: parent.id })).status, 'ok');
  await s.api.exportArchive(s.ws);
  const dest = await archiveFixture(t, { specs: [spec] });
  assert.notEqual(s.ws.id, dest.ws.id);
  const select = picker(t);
  const preview = await select(dest, s.saved[0].blob);
  const first = await preview.page();
  assert.deepEqual(
    first.items.map(item => item.id),
    [parent.id]
  );
  assert.equal(first.next, 1);
  assert.equal((await first.apply()).status, 'finished');
  const second = await preview.page({ offset: first.next });
  assert.equal(second.next, undefined);
  assert.equal(second.items[0].status, 'ready');
  await assert.rejects(dest.api.get(dest.ws, s.key), { code: 'not_found' });
  assert.equal((await second.apply()).status, 'finished');
  const restored = await dest.api.get(dest.ws, s.key);
  assert.equal(restored.values.parent, parent.id);
  assert.notEqual(restored.values.asset, asset);
  const file = await dest.api.readAttachment(dest.ws, {
    ...s.target,
    file: restored.values.asset,
  });
  assert.equal(await file.text(), 'کتاب');
  assert.equal(
    dest.review.log.filter(item => item.kind === 'record-bulk').length,
    2
  );
  preview.dispose();
});

test('unprepared destinations do not offer imports or dry-run creates', async t => {
  const s = await archiveFixture(t);
  await s.create({});
  await s.api.exportArchive(s.ws);
  const dest = await archiveFixture(t, {
    granted: ['records.read', 'records.write', 'records.files.write'],
  });
  const select = picker(t);
  await assert.rejects(select(dest, s.saved[0].blob), { code: 'version' });
  await assert.rejects(
    dest.api.previewBulk(dest.ws, [
      { ...s.key, action: 'create', values: { name: 'First' } },
    ]),
    { code: 'version' }
  );
  assert.equal(dest.review.log.length, 0);
});

test('protected states warn on export and reject an impossible fresh restore before any write', async t => {
  const specs = [
    {
      type: 'entry',
      version: 1,
      fields: [
        { key: 'name', kind: 'text' },
        {
          key: 'state',
          kind: 'choice',
          required: true,
          options: ['open', 'closed'],
        },
      ],
      checks: {
        version: 1,
        rules: [
          {
            kind: 'transition',
            field: 'state',
            initial: ['open'],
            edges: [{ from: 'open', to: 'closed' }],
          },
        ],
      },
    },
  ];
  const s = await archiveFixture(t, { specs });
  const { record } = await s.create({ state: 'open' });
  assert.equal(
    (await s.api.update(s.ws, record, { state: 'closed' })).status,
    'ok'
  );
  const result = await s.api.exportArchive(s.ws);
  assert.deepEqual(result.warnings, ['transition']);
  assert.deepEqual(s.review.log[0].warnings, ['transition']);
  const dest = await archiveFixture(t, { specs });
  const select = picker(t);
  await assert.rejects(select(dest, s.saved[0].blob), { code: 'version' });
  assert.equal(dest.review.log.length, 0);
  assert.equal((await dest.api.query(dest.ws, 'entry')).total, 0);
  const skipped = await select(s, s.saved[0].blob, { duplicates: 'skip' });
  assert.deepEqual((await skipped.page()).skipped, [s.key]);
  skipped.dispose();
});

test('optional reference cycles use two independently approved stages and skip cannot change existing rows', async t => {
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
  const { record } = await s.create({});
  const other = { type: 'entry', id: crypto.randomUUID() };
  assert.equal(
    (
      await s.api.create(s.ws, {
        ...other,
        values: { name: 'Other', peer: record.id },
      })
    ).status,
    'ok'
  );
  assert.equal(
    (await s.api.update(s.ws, record, { peer: other.id })).status,
    'ok'
  );
  const result = await s.api.exportArchive(s.ws);
  assert.deepEqual(result.warnings, ['references']);
  const select = picker(t);
  const skip = await select(s, s.saved[0].blob, { duplicates: 'skip' });
  assert.equal(skip.referenceUpdates, 2);
  const same = await skip.page();
  assert.equal(same.skipped.length, 2);
  const sameLinks = await skip.page({ offset: same.next });
  assert.equal(sameLinks.skipped.length, 2);
  assert.deepEqual(sameLinks.items, []);
  skip.dispose();
  const dest = await archiveFixture(t, { specs });
  const preview = await select(dest, s.saved[0].blob);
  const first = await preview.page();
  assert.equal(first.stage, 'records');
  assert.equal((await first.apply()).status, 'finished');
  assert.equal((await dest.api.get(dest.ws, s.key)).values.peer, undefined);
  const then = await preview.page({ offset: first.next });
  assert.equal(then.stage, 'references');
  assert.equal(then.next, undefined);
  assert.equal((await then.apply()).status, 'finished');
  assert.equal((await dest.api.get(dest.ws, s.key)).values.peer, other.id);
  assert.equal((await dest.api.get(dest.ws, other)).values.peer, s.key.id);
  assert.deepEqual(
    dest.review.log.map(item => item.kind),
    ['record-bulk', 'record-bulk']
  );
  preview.dispose();
});

test('local archives include local data in a mixed package and reject dependencies that require a scoped target', async t => {
  const local = {
    type: 'entry',
    version: 1,
    fields: [{ key: 'name', kind: 'text' }],
  };
  const scoped = {
    type: 'reading',
    version: 1,
    fields: [{ key: 'zone', kind: 'text', required: true }],
    scope: { field: 'zone' },
  };
  const s = await archiveFixture(t, { specs: [local, scoped] });
  await assert.rejects(s.api.prepare(s.ws, scoped.type), {
    code: 'unavailable',
  });
  await s.api.create(s.ws, {
    type: 'entry',
    id: crypto.randomUUID(),
    values: { name: 'Local' },
  });
  const result = await s.api.exportArchive(s.ws);
  assert.deepEqual(result.types, ['entry']);
  assert.equal(result.records, 1);
  const dependent = {
    ...local,
    fields: [
      ...local.fields,
      { key: 'link', kind: 'reference', targetType: 'reading' },
    ],
  };
  const other = await archiveFixture(t, { specs: [dependent, scoped] });
  await assert.rejects(other.api.exportArchive(other.ws), {
    code: 'unavailable',
  });
  assert.equal(other.saved.length, 0);
  assert.equal(other.review.log.length, 0);
});

test('an installed version omitting a previously prepared local type cannot save a truncated archive', async t => {
  const spec = {
    type: 'entry',
    version: 1,
    fields: [{ key: 'name', kind: 'text' }],
  };
  const first = await archiveFixture(t, {
    specs: [spec, { ...spec, type: 'other' }],
  });
  await first.api.create(first.ws, {
    type: 'other',
    id: crypto.randomUUID(),
    values: { name: 'older' },
  });
  const latest = await archiveFixture(t, { specs: [spec], name: first.ws.id });
  await assert.rejects(latest.api.exportArchive(latest.ws), {
    code: 'version',
  });
  assert.equal(latest.saved.length, 0);
  assert.equal(latest.review.log.length, 0);
  assert.equal((await first.api.query(first.ws, 'other')).total, 1);
});

test('related conditions are checked against the planned destination before the first approval', async t => {
  const specs = [
    {
      type: 'entry',
      version: 1,
      fields: [
        { key: 'name', kind: 'text' },
        { key: 'phase', kind: 'choice', options: ['a', 'b'] },
        { key: 'peer', kind: 'reference', targetType: 'entry' },
      ],
      checks: {
        version: 1,
        rules: [
          {
            kind: 'related',
            field: 'peer',
            targetField: 'phase',
            oneOf: ['a'],
          },
        ],
      },
    },
  ];
  const s = await archiveFixture(t, { specs });
  const { record } = await s.create({ phase: 'a' });
  const other = { type: 'entry', id: crypto.randomUUID() };
  assert.equal(
    (
      await s.api.create(s.ws, {
        ...other,
        values: { name: 'Child', peer: record.id },
      })
    ).status,
    'ok'
  );
  assert.equal((await s.api.update(s.ws, record, { phase: 'b' })).status, 'ok');
  const result = await s.api.exportArchive(s.ws);
  assert(result.warnings.includes('transition'));
  const select = picker(t);
  const dest = await archiveFixture(t, { specs });
  await assert.rejects(select(dest, s.saved[0].blob), { code: 'version' });
  assert.equal(dest.review.log.length, 0);
  assert.equal((await dest.api.query(dest.ws, 'entry')).total, 0);
  assert.equal(
    (
      await dest.api.create(dest.ws, {
        ...s.key,
        values: { name: 'Existing', phase: 'a' },
      })
    ).status,
    'ok'
  );
  await assert.rejects(select(dest, s.saved[0].blob, { duplicates: 'merge' }), {
    code: 'version',
  });
  assert.equal(dest.review.log.length, 0);
  const preview = await select(dest, s.saved[0].blob, { duplicates: 'skip' });
  const page = await preview.page();
  assert.deepEqual(page.skipped, [s.key]);
  assert.equal((await page.apply()).status, 'finished');
  assert.equal((await dest.api.get(dest.ws, other)).values.peer, record.id);
  assert.equal((await dest.api.get(dest.ws, s.key)).values.phase, 'a');
  preview.dispose();
});

test('scoped restore probes the exact create, preserves denials, and rejects scope changes', async t => {
  const spec = {
    type: 'entry',
    version: 1,
    fields: [
      { key: 'name', kind: 'text', required: true },
      { key: 'zone', kind: 'text', required: true },
    ],
    scope: { field: 'zone' },
  };
  const s = await archiveFixture(t, { cloud: true, specs: [spec] });
  const select = picker(t);
  const enrollmentId = crypto.randomUUID(),
    policyVersion = crypto.randomUUID();
  const values = { name: 'Kit', zone: 'east' };
  const item = {
    ...s.key,
    version: crypto.randomUUID(),
    schemaVersion: 1,
    values,
  };
  let mode = 'denied',
    writes = 0,
    probes = 0;
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (name, input) => {
    const { task, ...scope } = input;
    if (name === 'workspace.records.access')
      return {
        ...scope,
        result: {
          status: 'connected',
          authority: {
            enrollmentId,
            policyVersion,
            leaseId: crypto.randomUUID(),
          },
        },
      };
    if (name === 'workspace.records.query')
      return {
        ...scope,
        result: {
          status: 'page',
          items: [item],
          total: 1,
          snapshot: 'd'.repeat(64),
        },
      };
    assert.equal(name, 'workspace.records');
    if (task.action === 'save') {
      writes++;
      assert.deepEqual(task.patch.values, values);
      assert.equal(task.patch.id, item.id);
      return { ...scope, result: { status: 'ok', record: item } };
    }
    assert.equal(task.action, 'get');
    const deny = {
      ...scope,
      result: { status: 'error', code: 'permission_denied' },
    };
    if (!task.writable) return deny;
    probes++;
    assert.equal(task.writable.operation, 'create');
    assert.deepEqual(task.writable.proposal, { values });
    if (mode === 'denied') return deny;
    if (mode === 'guard')
      return {
        ...scope,
        result: {
          status: 'invalid',
          issues: [{ field: 'name', code: 'approval' }],
        },
      };
    return { ...scope, result: { status: 'error', code: 'not_found' } };
  };
  await s.api.exportArchive(s.ws);
  const blob = s.saved[0].blob;
  const preview = await select(s, blob);
  await assert.rejects(preview.page(), { code: 'permission_denied' });
  assert.equal(probes, 1);
  mode = 'guard';
  const refused = await preview.page();
  assert.equal(refused.items[0].status, 'invalid');
  assert.equal(refused.items[0].issues[0].code, 'approval');
  await assert.rejects(refused.apply(), stale);
  assert.equal(writes, 0);
  mode = 'create';
  const page = await preview.page();
  assert.equal(page.items[0].status, 'ready');
  assert.equal((await page.apply()).items[0].status, 'saved');
  assert.equal(writes, 1);
  preview.dispose();
  for (const scope of [undefined, { field: 'name' }]) {
    const dest = await archiveFixture(t, {
      cloud: true,
      specs: [{ ...spec, scope }],
    });
    dest.server.realtime.subscribe = name =>
      dest.topic(name).pipe(startWith({ type: 'ready' }));
    dest.server.realtime.request = s.server.realtime.request;
    await assert.rejects(select(dest, blob), { code: 'version' });
  }
  assert.equal(writes, 1);
});

test('cloud export checks the file grant and every pinned snapshot before releasing bytes', async t => {
  const s = await archiveFixture(t, { cloud: true });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const enrollmentId = crypto.randomUUID(),
    policyVersion = crypto.randomUUID();
  const file = crypto.randomUUID(),
    snapshot = 'd'.repeat(64);
  const item = {
    ...s.key,
    version: crypto.randomUUID(),
    schemaVersion: 1,
    values: { name: 'First', asset: file },
  };
  const pages = [],
    requests = [];
  let files = false,
    allowed = true;
  s.server.realtime.request = async (name, input) => {
    const { task, ...scope } = input;
    if (name === 'workspace.records.access') {
      return {
        ...scope,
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
    const deny = {
      ...scope,
      result: { status: 'error', code: 'permission_denied' },
    };
    if (name === 'workspace.records.query') {
      pages.push(task);
      return allowed
        ? {
            ...scope,
            result: { status: 'page', items: [item], total: 1, snapshot },
          }
        : deny;
    }
    if (name === 'workspace.records.file') {
      requests.push(task);
      return files
        ? {
            ...scope,
            result: { status: 'file', file, mime: 'text/plain', bytes: 'b2s=' },
          }
        : deny;
    }
    throw new Error('Unexpected request');
  };
  const denied = { code: 'permission_denied' };
  await assert.rejects(s.api.exportArchive(s.ws), denied);
  assert.equal(s.review.log.length, 0);
  assert.deepEqual(requests, [
    { id: s.key.id, field: 'asset', action: 'export', file },
  ]);
  files = true;
  s.review.decide = () => {
    allowed = false;
    return true;
  };
  await assert.rejects(s.api.exportArchive(s.ws), denied);
  assert.equal(s.review.log.length, 1);
  assert.equal(s.saved.length, 0);
  assert(
    pages.every(
      task =>
        task.action === 'export' &&
        task.types.length === 1 &&
        task.types[0] === 'entry'
    )
  );
  assert.deepEqual(
    pages.slice(-2).map(task => task.spec.snapshot),
    [snapshot, snapshot]
  );
  allowed = true;
  s.review.decide = () => true;
  assert.equal((await s.api.exportArchive(s.ws)).status, 'saved');
  assert.equal(s.saved.length, 1);
  assert.equal(s.topic('workspace.members.changed').observers.length, 0);
  assert.equal(s.topic('workspace.access.changed').observers.length, 0);
  assert.equal(s.topic('workspace.records.policy.changed').observers.length, 0);
});

test('record rule parity for a legacy archive, local create, merge and bulk never admits a missing conditional estimate', async t => {
  const select = picker(t);
  const legacy = {
    type: 'entry',
    version: 1,
    fields: [
      { key: 'name', kind: 'text', required: true },
      { key: 'phase', kind: 'choice', options: ['a', 'b'], required: true },
      { key: 'estimate', kind: 'duration' },
    ],
  };
  const origin = await archiveFixture(t, { specs: [legacy] });
  const bad = { name: 'First', phase: 'b' };
  const { record } = await origin.create(bad);
  await origin.api.exportArchive(origin.ws);
  const updated = await origin.api.update(origin.ws, record, { estimate: 7 });
  assert.equal(updated.status, 'ok');
  await origin.api.exportArchive(origin.ws);
  const [unrestricted, corrected] = origin.saved;
  const current = {
    ...legacy,
    version: 2,
    checks: {
      version: 1,
      rules: [
        { kind: 'requiredIf', when: 'phase', equals: 'b', field: 'estimate' },
      ],
    },
  };
  const dest = await archiveFixture(t, { specs: [current] });
  const { api, ws, review } = dest;
  const draft = { ...origin.key, values: bad };
  const issues = [{ field: 'estimate', code: 'required' }];
  assert.deepEqual(await api.create(ws, draft), { status: 'invalid', issues });
  const bulk = await api.previewBulk(ws, [{ ...draft, action: 'create' }]);
  assert.equal(bulk.items[0].status, 'invalid');
  assert.deepEqual(bulk.items[0].issues, issues);
  bulk.dispose();
  await assert.rejects(select(dest, unrestricted.blob), { code: 'version' });
  assert.equal((await api.query(ws, 'entry')).total, 0);
  assert.equal(review.log.length, 0);

  const initial = await api.create(ws, {
    ...origin.key,
    values: { ...bad, phase: 'a' },
  });
  assert.equal(initial.status, 'ok');
  const merge = await select(dest, unrestricted.blob, { duplicates: 'merge' });
  const refused = await merge.page();
  assert.equal(refused.items[0].status, 'invalid');
  assert.deepEqual(refused.items[0].issues, issues);
  merge.dispose();
  assert.equal(review.log.length, 0);
  assert.equal((await api.get(ws, origin.key)).version, initial.record.version);
  const allowed = await select(dest, corrected.blob, { duplicates: 'merge' });
  const page = await allowed.page();
  assert.equal((await page.apply()).items[0].status, 'saved');
  assert.deepEqual((await api.get(ws, origin.key)).values, {
    ...bad,
    estimate: 7,
  });
  assert.equal(review.log.length, 1);
  allowed.dispose();
});
