import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { archiveFixture } from './record-archives-fixture.mjs';

const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' };

test('a staged record attachment remains private until its exact field is published', async t => {
  const s = await archiveFixture(t);
  const { api, ws } = s;
  const asset = await s.stage();
  await assert.rejects(s.read(asset), stale);
  await assert.rejects(s.create({ file: asset }), denied);
  await assert.rejects(
    api.create(ws, {
      type: s.key.type,
      id: crypto.randomUUID(),
      values: { name: 'Other', asset },
    }),
    denied
  );
  const { record } = await s.create({ asset });
  assert.equal(record.values.asset, asset);
  const file = await s.read(asset);
  assert.equal(await file.text(), 'کتاب');
  assert.equal(file.type, 'text/plain');
  await assert.rejects(
    api.readAttachment(ws, { ...s.target, field: 'file', file: asset }),
    stale
  );
  await assert.rejects(
    api.readAttachment(ws, { ...s.target, field: 'name', file: asset }),
    invalid
  );
  const newest = await s.stage(new Blob(['New']));
  const result = await api.update(ws, record, { asset: newest });
  await assert.rejects(s.read(asset), stale);
  assert.equal(await (await s.read(newest)).text(), 'New');
  const changed = await api.update(ws, result.record, { asset: null });
  await assert.rejects(s.read(newest), stale);
  assert.equal((await api.update(ws, changed.record, { asset })).status, 'ok');
  assert.equal(await (await s.read(asset)).text(), 'کتاب');
});

test('attachment writes and reads have distinct grants, including clearing a field', async t => {
  const s = await archiveFixture(t);
  const asset = await s.stage();
  s.host.grants.set(s.entry, ['records.files.write'], false);
  await assert.rejects(s.create({ asset }), denied);
  await assert.rejects(s.stage(), denied);
  s.host.grants.set(s.entry, ['records.files.write'], true);
  const { record } = await s.create({ asset });
  s.host.grants.set(s.entry, ['records.files.write'], false);
  await assert.rejects(s.api.update(s.ws, record, { asset: null }), denied);
  assert.equal((await s.read(asset)).type, 'text/plain');
  s.host.grants.set(s.entry, ['records.files.read'], false);
  await assert.rejects(s.read(asset), denied);
  assert.equal((await s.api.update(s.ws, record, { size: 3 })).status, 'ok');
});

test('reject invalid targets, empty or oversized files, malformed MIME, stale IDs and interrupted work', async t => {
  const s = await archiveFixture(t);
  await assert.rejects(s.stage(new Blob([])), invalid);
  await assert.rejects(
    s.stage(new Blob([new Uint8Array(2 * 1024 * 1024 + 1)])),
    { code: 'limit' }
  );
  await assert.rejects(s.stage(new Blob(['x'], { type: 'invalid' })), invalid);
  await assert.rejects(s.stage({ size: 1, type: 'text/plain' }), invalid);
  await assert.rejects(s.read('not a file'), invalid);
  await assert.rejects(s.create({ asset: crypto.randomUUID() }), denied);
  assert.deepEqual(s.api.validate('entry', { name: 'x', asset: 'bad' }), [
    { field: 'asset', code: 'type' },
  ]);
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(
    s.api.stageAttachment(s.ws, s.target, new Blob(['one']), {
      signal: stop.signal,
    }),
    { name: 'AbortError' }
  );
  s.host.binding.canWriteWorkspace = false;
  await assert.rejects(s.stage(), denied);
});

test('a file stage expires, but a committed attachment survives its staging deadline', async t => {
  const s = await archiveFixture(t);
  const asset = await s.stage(),
    other = await s.stage();
  const { record } = await s.create({ asset });
  const then = Date.now();
  t.mock.method(Date, 'now', () => then + 16 * 60_000);
  await assert.rejects(s.api.update(s.ws, record, { asset: other }), denied);
  assert.equal(await (await s.read(asset)).text(), 'کتاب');
  await s.stage();
  assert.equal(await (await s.read(asset)).text(), 'کتاب');
});

test('file replies are bound to their requested lease, type, user, field and exact file ID', async t => {
  const s = await archiveFixture(t, { cloud: true });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const file = crypto.randomUUID();
  const enrollmentId = crypto.randomUUID(),
    policyVersion = crypto.randomUUID();
  let change = (_scope, _result) => ({});
  const calls = [];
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
    assert.equal(name, 'workspace.records.file');
    calls.push(input);
    const result =
      task.action === 'stage'
        ? { status: 'staged', file }
        : { status: 'file', file, mime: 'text/plain', bytes: 'b2s=' };
    return { ...scope, result, ...change(scope, result) };
  };
  assert.equal(await s.stage(new Blob(['ok'])), file);
  assert.equal(await (await s.read(file)).text(), 'ok');
  assert.equal(calls[0].task.bytes, 'b2s=');
  assert.equal(calls[1].task.id, s.key.id);
  assert.notEqual(calls[0].authority.leaseId, calls[1].authority.leaseId);
  change = () => ({ accountId: 'other' });
  await assert.rejects(s.read(file), denied);
  change = () => ({ type: 'another' });
  await assert.rejects(s.read(file), denied);
  change = ({ authority }) => ({
    authority: { ...authority, leaseId: crypto.randomUUID() },
  });
  await assert.rejects(s.read(file), denied);
  change = (_, result) => ({
    result: { ...result, file: crypto.randomUUID() },
  });
  await assert.rejects(s.read(file), { code: 'unavailable' });
  change = () => ({ result: { status: 'error', code: 'permission_denied' } });
  await assert.rejects(s.read(file), denied);
});

test('bulk attachment review and its inverse expire across a file-write grant loss', async t => {
  const s = await archiveFixture(t);
  const { record } = await s.create({ asset: await s.stage() });
  const edit = () =>
    s.api.previewBulk(s.ws, [
      {
        type: 'entry',
        id: record.id,
        version: record.version,
        action: 'update',
        values: { asset: null },
      },
    ]);
  const change = value =>
    s.host.grants.set(s.entry, ['records.files.write'], value);
  change(false);
  await assert.rejects(edit(), denied);
  change(true);
  const held = await edit();
  change(false);
  change(true);
  await assert.rejects(held.apply(), stale);
  const pending = await edit();
  s.review.decide = () => {
    change(false);
    change(true);
    return true;
  };
  await assert.rejects(pending.apply());
  assert.equal((await s.api.get(s.ws, s.key)).version, record.version);
  s.review.decide = () => true;
  const cleared = await (await edit()).apply();
  assert.equal(cleared.status, 'finished');
  change(false);
  change(true);
  await assert.rejects(cleared.undo(), stale);
});

test('local cleanup counts both current and staged files and clears only this workspace', async t => {
  const s = await archiveFixture(t);
  const other = await archiveFixture(t);
  const blob = new Blob(['کتاب']);
  const { record } = await s.create({ asset: await s.stage(blob) });
  const pending = new Blob(['second']);
  await s.stage(pending);
  const otherFile = await other.stage(blob);
  await other.create({ asset: otherFile });
  const id = s.entry.manifest.id;
  await s.host.enable(id, false);
  // Configured types stay active until reload. Reopen without configuring.
  const { host } = await collaboration(t, { name: s.ws.id, cloud: false });
  await host.enable(id, false);
  const signal = new AbortController().signal;
  const details = await host.pluginData(id, { signal });
  assert.equal(details.files, 2);
  assert.equal(details.fileBytes, blob.size + pending.size);
  assert.equal(details.shared, 1);
  await host.pluginData(id, { signal, remove: true });
  const after = await host.pluginData(id, { signal });
  assert.equal(after.files, 0);
  assert.equal(after.fileBytes, 0);
  assert.equal(after.shared, 0);
  assert.notEqual(record.values.asset, otherFile);
  assert.equal(await (await other.read(otherFile)).text(), 'کتاب');
});

test('Resumable private attachments verify each part and reopen with fresh bound leases', async t => {
  const s = await archiveFixture(t, { cloud: true });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const file = crypto.randomUUID(),
    enrollmentId = crypto.randomUUID();
  let policyVersion = crypto.randomUUID();
  const size = 8 * 1024 ** 2;
  const bytes = new Uint8Array(size).fill(107);
  const end = Uint8Array.of(87, 88, 89, 90);
  const src = new Blob([bytes, end], { type: 'text/plain' });
  const data = [bytes, end].map(b => Buffer.from(b).toString('base64'));
  const expected = await Promise.all(
    [bytes, end].map(async b =>
      Buffer.from(await crypto.subtle.digest('SHA-256', b)).toString('hex')
    )
  );
  const calls = [],
    leases = new Set();
  let mode = 'resume';
  const upload = options => s.api.stageAttachment(s.ws, s.target, src, options);
  s.server.realtime.request = async (name, { task, ...scope }, options) => {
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
    assert.equal(name, 'workspace.records.file');
    assert.equal(options.timeoutMs, 30_000);
    assert(!leases.has(scope.authority.leaseId));
    leases.add(scope.authority.leaseId);
    calls.push(task.action);
    const answer = body => ({ ...scope, result: { file, ...body } });
    if (task.action === 'begin') {
      assert.equal(task.size, src.size);
      assert.deepEqual(task.hashes, expected);
      if (mode === 'change') policyVersion = crypto.randomUUID();
      return answer({ status: 'upload', next: mode === 'overflow' ? 3 : 1 });
    }
    assert.equal(task.file, file);
    if (task.action === 'part') {
      assert.equal(task.index, 1);
      assert.equal(task.bytes, data[1]);
      return answer({ status: 'upload', next: mode === 'stall' ? 1 : 2 });
    }
    if (task.action === 'finish') return answer({ status: 'staged' });
    if (task.action === 'cancel') return answer({ status: 'cancelled' });
    assert.equal(task.action, 'read');
    if (task.part === undefined)
      return answer({
        status: 'manifest',
        size: src.size,
        mime: src.type,
        hashes: mode === 'new-manifest' ? [...expected].reverse() : expected,
      });
    return answer({
      status: 'file',
      mime: src.type,
      bytes:
        mode === 'corrupt' && task.part === 1 ? 'QUJDRA==' : data[task.part],
    });
  };
  const progress = [];
  const report = { onProgress: value => progress.push(value) };
  assert.equal(await upload(report), file);
  assert.deepEqual(calls.splice(0), ['begin', 'part', 'finish']);
  assert.deepEqual(progress.splice(0), [
    { completed: size, total: src.size },
    { completed: src.size, total: src.size },
  ]);
  const downloaded = await s.api.readAttachment(
    s.ws,
    { ...s.target, file },
    report
  );
  assert.equal(downloaded.type, src.type);
  assert.equal(downloaded.size, src.size);
  assert.deepEqual(
    new Uint8Array(await downloaded.slice(size).arrayBuffer()),
    end
  );
  assert.deepEqual(calls.splice(0), ['read', 'read', 'read', 'read']);
  assert.deepEqual(progress.splice(0), [
    { completed: size, total: src.size },
    { completed: src.size, total: src.size },
  ]);
  // Finishing local verification may take longer than the last part request.
  // The host must still have the same grant and file when it returns the Blob.
  const atFinish = notify =>
    s.api.readAttachment(
      s.ws,
      { ...s.target, file },
      {
        onProgress({ completed, total }) {
          if (completed === total) notify();
        },
      }
    );
  await assert.rejects(
    atFinish(() => {
      policyVersion = crypto.randomUUID();
    }),
    denied
  );
  await assert.rejects(
    atFinish(() => {
      mode = 'new-manifest';
    }),
    { code: 'unavailable' }
  );
  mode = 'corrupt';
  await assert.rejects(s.read(file), { code: 'unavailable' });
  calls.length = 0;
  mode = 'change';
  await assert.rejects(upload(), denied);
  assert.deepEqual(calls.splice(0), ['begin']);
  mode = 'overflow';
  await assert.rejects(upload(), { code: 'unavailable' });
  assert.deepEqual(calls.splice(0), ['begin']);
  mode = 'stall';
  await assert.rejects(upload(), { code: 'unavailable' });
  assert.deepEqual(calls.splice(0), ['begin', 'part']);
  mode = 'abort';
  const controller = new AbortController();
  await assert.rejects(
    upload({ signal: controller.signal, onProgress: () => controller.abort() })
  );
  assert.deepEqual(calls.splice(0), ['begin', 'cancel']);
  const unit = new Blob([new Uint8Array(1024 ** 2)]);
  await assert.rejects(
    s.stage(new Blob(Array.from({ length: 251 }, () => unit))),
    { code: 'limit' }
  );
  assert.deepEqual(calls, []);
});

test('Private one-part files use the same host API when a shared type has a large pool', async t => {
  const s = await archiveFixture(t, { cloud: true });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const file = crypto.randomUUID(),
    enrollmentId = crypto.randomUUID(),
    policyVersion = crypto.randomUUID();
  const sent = [];
  s.server.realtime.request = async (name, { task, ...scope }) => {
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
    sent.push(task.action);
    assert.equal(task.action === 'finish' || task.bytes === 'YWJj', true);
    const result =
      task.action === 'finish'
        ? { status: 'staged', file }
        : { status: 'upload', file, next: task.action === 'stage' ? 0 : 1 };
    return { ...scope, result };
  };
  assert.equal(await s.stage(new Blob(['abc'])), file);
  assert.deepEqual(sent, ['stage', 'part', 'finish']);
});
