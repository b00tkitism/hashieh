import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { archiveFixture } from './record-archives-fixture.mjs';

const grants = [
  'storage',
  'storage.export',
  'storage.import',
  'workspace.write',
  'notes.read',
  'notes.export',
];
const invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  conflict = { code: 'conflict' };

async function setup(t, cloud = false, granted = grants) {
  const s = await archiveFixture(t, { cloud, granted, specs: [] });
  s.host.binding.userData = app.userDataServices();
  if (cloud)
    s.server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
  const storage = s.ctx.storage;
  const grant = (name, enabled) => s.host.grants.set(s.entry, [name], enabled);
  const save = (sections, opts) =>
    storage.exportArchive(s.ws, { sections, ...opts });
  return { ...s, grant, save, storage };
}

function picker(t) {
  const queue = [];
  t.mock.method(HTMLInputElement.prototype, 'click', function () {
    assert.equal(this.accept, '.affine-storage');
    const blob = queue.shift();
    if (!blob) return this.oncancel?.(new Event('cancel'));
    Object.defineProperty(this, 'files', {
      value: [new File([blob], 'test.affine-storage')],
    });
    this.onchange?.(new Event('change'));
  });
  return (s, sections, options, blob = s.saved[0]?.blob) => {
    queue.push(blob);
    return s.storage.previewImport(s.ws, { sections, ...options });
  };
}

async function note(t, s) {
  const { ctx, ws } = s;
  const id = await ctx.docs.create(ws, {
    title: 'Excluded title',
    template: true,
    blocks: [{ flavour: 'affine:paragraph', text: 'Sensitive paragraph' }],
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const block = doc
    .blocks()
    .find(item => item.flavour === 'affine:paragraph').id;
  const body = s.workspace.docCollection.docs.get(id).spaceDoc;
  const records = doc.records(block);
  const text = doc.sharedText(block, 'caption');
  const content = body.getMap('blocks').get(block).get('prop:text');
  const span = { kind: 'text', blockId: block, offset: 0, length: 9 };
  doc.transact(() => {
    records.set('position', { index: 17 });
    text.set('حاشیه');
  });
  const anchor = await ctx.anchors.create(ws, id, span);
  const clear = async () => {
    doc.transact(() => {
      records.delete('position');
      text.set('');
    });
    await ctx.anchors.remove(ws, id, anchor);
  };
  return { id, block, records, text, span, anchor, body, clear, content };
}

test('device, user and workspace maps keep their separate destinations, with a review for each', async t => {
  const s = await setup(t);
  const select = picker(t);
  const sections = ['device', 'user', 'workspace'];
  const { device, user, workspace } = s.storage;
  device.set('value', false);
  user.set('value', 'private');
  workspace.set('value', { text: 'آبی' });
  s.workspace.rootYDoc
    .getMap('plugin:org.example.other')
    .set('hidden', 'unrelated value');
  const result = await s.save(sections);
  assert.equal(result.status, 'saved');
  assert.deepEqual(
    result.sections.map(x => x.entries),
    [1, 1, 1]
  );
  const { blob, name } = s.saved[0];
  assert.equal(name, plugin + '.affine-storage');
  assert.equal(result.bytes, blob.size);
  assert.doesNotMatch(await blob.text(), /unrelated value/);
  for (const section of sections) s.storage[section].delete('value');
  const copy = await select(s, sections);
  assert.equal(copy.formatVersion, 1);
  assert.equal(copy.extensionVersion, s.entry.manifest.version);
  assert.equal(s.review.log.length, 1);
  assert.equal(s.review.log[0].kind, 'storage-archive');
  assert.equal(await copy.restore('device'), 'restored');
  assert.equal(device.get('value'), false);
  assert.equal(workspace.get('value'), undefined);
  await assert.rejects(copy.restore('device'), stale);
  assert.equal(await copy.restore('user'), 'restored');
  assert.equal(user.get('value'), 'private');
  assert.equal(await copy.restore('workspace'), 'restored');
  assert.deepEqual(workspace.get('value'), { text: 'آبی' });
  assert.deepEqual(
    s.review.log.slice(1).map(item => item.sections[0].section),
    sections
  );
  await assert.rejects(copy.restore('workspace'), stale);
});

test('local binary records preserve ordered history and generate fresh compare-and-set revisions', async t => {
  const s = await setup(t);
  const select = picker(t);
  const store = await s.storage.local.open('notes', { version: 2, history: 3 });
  await store.commit([{ key: 'record', value: { tag: 'first' } }]);
  await store.commit([
    { key: 'record', value: new Uint8Array([0, 5, 199]).buffer },
  ]);
  await store.commit([{ key: 'record', value: 'latest' }]);
  const before = await store.get('record');
  const result = await s.save(['local']);
  assert.equal(result.sections[0].history, 2);
  await store.commit([{ key: 'record', delete: true }]);
  const copy = await select(s, ['local']);
  assert.equal(copy.sections[0].entries, 1);
  assert.equal((await store.keys()).length, 0);
  assert.equal(await copy.restore('local'), 'restored');
  const after = await store.get('record');
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.value, 'latest');
  const history = await store.history('record');
  assert.deepEqual([...new Uint8Array(history[0].value)], [0, 5, 199]);
  assert.deepEqual(history[1].value, { tag: 'first' });
  const repeat = await select(s, ['local']);
  assert.equal(repeat.sections[0].unchanged, 1);
  assert.equal(repeat.sections[0].conflicts, 0);
  repeat.dispose();
});

test('stable note data includes extension records, shared text and anchors, excluding native note contents', async t => {
  const s = await setup(t);
  const select = picker(t);
  const n = await note(t, s);
  const options = { notes: [n.id] };
  n.body
    .getMap('ext:org.example.other:' + n.block)
    .set('secret', 'other extension');
  const result = await s.save(['documents'], options);
  assert.equal(result.sections[0].entries, 3);
  assert.doesNotMatch(
    await s.saved[0].blob.text(),
    /other extension|Sensitive paragraph|Excluded title/
  );
  await n.clear();
  const copy = await select(s, ['documents'], options);
  assert.equal(await copy.restore('documents'), 'restored');
  assert.equal(n.text.value, 'حاشیه');
  assert.deepEqual(n.records.get('position'), { index: 17 });
  assert.deepEqual(
    (await s.ctx.anchors.resolve(s.ws, n.id, n.anchor)).target,
    n.span
  );
  await n.clear();
  n.content.delete(0, 1);
  n.content.insert(0, 'X');
  await assert.rejects(select(s, ['documents'], options), conflict);
  assert.equal(n.text.value, '');
});

test('a remaining anchor on another carrier cannot be silently duplicated', async t => {
  const s = await setup(t);
  const select = picker(t);
  const n = await note(t, s);
  const options = { notes: [n.id] };
  await s.save(['documents'], options);
  await n.clear();
  n.body.getMap('ext:' + plugin + '$anchors:other').set(n.anchor, { v: 0 });
  const copy = await select(s, ['documents'], options);
  assert.equal(copy.sections[0].conflicts, 1);
  await assert.rejects(copy.restore('documents'), conflict);
  assert.equal(n.text.value, '');
  copy.dispose();
});

test('verified workspace and selected block holds restore exactly one content-addressed file', async t => {
  const s = await setup(t);
  const select = picker(t);
  const n = await note(t, s);
  const options = { notes: [n.id] };
  const data = new Map();
  const native = s.workspace.engine.blob;
  native.get = async key => data.get(key);
  native.set = async item => {
    data.set(item.key, item);
  };
  const ref = { doc: n.id, block: n.block };
  const { blobs } = s.storage;
  const id = await blobs.put(
    new Blob(['archive bytes'], { type: 'text/plain' }),
    { ref: 'workspace' }
  );
  blobs.retain(id, ref);
  const result = await s.save(['files'], options);
  assert.equal(result.sections[0].entries, 1);
  blobs.release(id, 'workspace');
  blobs.release(id, ref);
  data.clear();
  const copy = await select(s, ['files'], options);
  assert.equal(await copy.restore('files'), 'restored');
  assert.equal(await (await blobs.get(id)).text(), 'archive bytes');
  assert.ok(
    [...s.workspace.rootYDoc.getMap('plugin:$blobs').keys()].some(key =>
      key.endsWith(id)
    )
  );
  assert.ok(
    [...n.body.getMap('ext:$blobs:' + n.block).keys()].some(key =>
      key.endsWith(id)
    )
  );
});

test('workspace holds and a successful read alone are insufficient evidence of file ownership', async t => {
  const s = await setup(t);
  const native = s.workspace.engine.blob;
  const read = t.mock.fn(async () => ({
    data: new Uint8Array([1]),
    mime: 'text/plain',
  }));
  native.get = read;
  const { blobs } = s.storage;
  await blobs.get('unproven');
  blobs.retain('unproven', 'workspace');
  await assert.rejects(s.save(['files']), { code: 'unavailable' });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(s.review.log.length, 0);
  assert.equal(s.saved.length, 0);
});

test('reviewing existing and racing values never overwrites the destination or applies other entries', async t => {
  const s = await setup(t);
  const select = picker(t);
  const { device } = s.storage;
  device.set('one', 1);
  device.set('two', 2);
  const sections = ['device'];
  await s.save(sections);
  device.clear();
  device.set('two', 3);
  const failed = await select(s, sections);
  assert.equal(failed.sections[0].conflicts, 1);
  failed.sections[0].conflicts = 0;
  await assert.rejects(failed.restore('device'), conflict);
  failed.dispose();
  assert.equal(device.get('one'), undefined);
  device.clear();
  const changed = await select(s, sections);
  s.review.decide = () => {
    device.set('two', 4);
    return true;
  };
  await assert.rejects(changed.restore('device'), stale);
  assert.deepEqual(device.entries(), { two: 4 });
  changed.dispose();
});

test('the verified directory, requested sections, account and workspace bind an import', async t => {
  const s = await setup(t);
  const select = picker(t);
  const sections = ['device'];
  s.storage.device.set('name', 'old');
  await s.save(sections);
  const blob = s.saved[0].blob;
  const changed = new Blob([blob.slice(0, -1), 'Q']);
  await assert.rejects(select(s, sections, {}, changed), invalid);
  await assert.rejects(select(s, ['user']), invalid);
  const dest = await setup(t);
  await assert.rejects(select(dest, sections, {}, blob), invalid);
  assert.equal(dest.review.log.length, 0);
  assert.equal(dest.storage.device.get('name'), undefined);
  assert.equal(await select(dest, sections), 'cancelled');
});

test('export and restore approvals cannot survive grant revocation or source changes', async t => {
  const s = await setup(t);
  const select = picker(t);
  const sections = ['device'];
  s.storage.device.set('entry', 'initial');
  s.review.decide = () => {
    s.storage.device.set('entry', 'pending');
    return true;
  };
  await assert.rejects(s.save(sections), stale);
  assert.equal(s.saved.length, 0);
  s.review.decide = () => {
    s.grant('storage.export', false);
    s.grant('storage.export', true);
    return true;
  };
  await assert.rejects(s.save(sections));
  assert.equal(s.saved.length, 0);
  s.review.decide = () => true;
  await s.save(sections);
  s.storage.device.clear();
  const held = await select(s, sections);
  s.grant('storage.import', false);
  s.grant('storage.import', true);
  await assert.rejects(held.restore('device'), stale);
  assert.deepEqual(s.storage.device.entries(), {});
});

test('cloud permission changes interrupt approval while unrelated quota refreshes leave it usable', async t => {
  const s = await setup(t, true);
  s.storage.device.set('pin', 1);
  s.review.decide = () => {
    s.topic('workspace.access.changed').next({
      changed: true,
      reason: 'quota-state-changed',
    });
    return true;
  };
  assert.equal((await s.save(['device'])).status, 'saved');
  s.review.decide = () => {
    s.server.access.permissions.Workspace_Sync = false;
    return true;
  };
  await assert.rejects(s.save(['device']), { code: 'permission_denied' });
  assert.equal(s.saved.length, 1);
});

test('review cancellation, release of a preview and abort before a write all leave storage intact', async t => {
  const s = await setup(t);
  const select = picker(t);
  const sections = ['device'];
  s.storage.device.set('pinned', true);
  s.review.decide = () => false;
  assert.equal((await s.save(sections)).status, 'cancelled');
  assert.equal(s.saved.length, 0);
  s.review.decide = () => true;
  await s.save(sections);
  s.storage.device.clear();
  const preview = await select(s, sections);
  await assert.rejects(s.save(sections), { code: 'busy' });
  s.review.decide = () => false;
  assert.equal(await preview.restore('device'), 'cancelled');
  const abort = new AbortController();
  s.review.decide = () => {
    abort.abort();
    return true;
  };
  await assert.rejects(preview.restore('device', { signal: abort.signal }));
  assert.equal(s.storage.device.get('pinned'), undefined);
  s.review.decide = () => true;
  assert.equal((await s.save(sections)).status, 'saved');
});
