import assert from 'node:assert/strict';
import { test } from 'node:test';

import { unzipSync, zipSync } from 'fflate';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const write = 'workspace.write';
const give = 'notes.export';
const take = 'notes.import';
const storage = 'storage';
const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const cancelled = { status: 'cancelled' };
const zipFile = (data, name = 'Page.bs.zip') =>
  new File([data], name, { type: 'application/zip' });
const decode = value => new TextDecoder().decode(value);

async function setup(t, { cloud = false, asset = true, native = true } = {}) {
  const saved = [],
    reviews = [],
    steps = [],
    picked = [],
    files = new Map();
  const control = { confirm: () => true, save: () => true, progress: () => {} };
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities: [read, write, give, take, storage] },
    engine: {
      blob: {
        registerSource: async () => {},
        unregisterSource: async () => {},
        get: async key => files.get(key),
        set: async file => void files.set(file.key, file),
      },
    },
    hostOptions: {
      confirmChange: async review => {
        reviews.push(review);
        return control.confirm(review);
      },
      ...(native && {
        nativeSave: async (blob, name, opts) => {
          saved.push({ blob, name, opts });
          return { saved: control.save() };
        },
      }),
    },
  });
  const { ctx, ws, workspace, server, host } = page;
  const sourceId = asset
    ? await ctx.storage.blobs.put(
        new Blob(['نسخه محرمانه'], { type: 'text/plain' })
      )
    : null;
  const id = await ctx.docs.create(ws, {
    title: 'Transfer · یادداشت',
    blocks: [
      { flavour: 'affine:paragraph', text: 'Approved line' },
      { flavour: 'affine:paragraph', text: 'فارسی' },
      ...(asset
        ? [
            {
              flavour: 'affine:attachment',
              props: { sourceId, name: 'first.txt' },
            },
          ]
        : []),
    ],
  });
  const first = (await ctx.docs.readBlocks(ws, id)).find(
    row => row.text === 'Approved line'
  ).id;
  await ctx.docs.edit(ws, id, doc => {
    doc.formatText(first, 0, 8, { bold: true });
    doc.records(first).set('custom', 'داده');
  });
  const visible = new Set([id]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => visible.has(k)).toSorted(),
    hasMore: false,
  });
  const binding = host.binding;
  binding.set(workspace, id);
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  t.mock.method(HTMLInputElement.prototype, 'click', function () {
    assert.equal(this.type, 'file');
    assert.equal(this.accept, '.zip');
    const file = picked.shift();
    if (!file) return this.oncancel?.(new Event('cancel'));
    Object.defineProperty(this, 'files', { value: [file] });
    this.onchange?.(new Event('change'));
  });
  const onProgress = progress => {
    steps.push(progress);
    control.progress(progress);
  };
  const send = (format = 'archive', options = {}) =>
    ctx.transfer.exportPage(ws, id, { format, onProgress, ...options });
  const receive = (file, options = {}) => {
    if (file) picked.push(file);
    return ctx.transfer.importArchive(ws, { onProgress, ...options });
  };
  const archive = async () => {
    assert.equal((await send()).status, 'saved');
    return zipFile(saved.at(-1).blob);
  };
  const count = () => workspace.docCollection.docs.size;
  const unpack = async file =>
    unzipSync(new Uint8Array(await file.arrayBuffer()));
  const content = key =>
    ctx.docs.readBlocks(ws, key, undefined, { textRuns: true, records: true });
  return {
    ...page,
    id,
    first,
    sourceId,
    files,
    saved,
    reviews,
    steps,
    picked,
    control,
    visible,
    binding,
    grant,
    send,
    receive,
    archive,
    unpack,
    count,
    content,
  };
}

test('the native AFFiNE archive round trip keeps text, rich marks, extension records and verified attachment bytes', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('native-transfer'));
  const root = (await s.content(s.id)).find(
    row => row.flavour === 'affine:page'
  );
  await s.ctx.docs.edit(s.ws, s.id, doc => {
    doc.records(root.id).set('onPage', 'Page root');
  });
  const output = await s.send();
  assert.deepEqual(output, {
    status: 'saved',
    format: 'archive',
    warnings: ['page-archive', 'extension-records'],
  });
  assert.equal(s.saved.length, 1);
  assert.equal(s.saved[0].name, 'Transfer · یادداشت.bs.zip');
  assert.equal(s.reviews[0].kind, 'native-export');
  assert.equal(s.reviews[0].doc.id, s.id);
  assert.equal(s.reviews[0].files, 1);
  assert.deepEqual(
    s.steps.map(step => step.phase),
    ['checking', 'reading', 'review', 'rendering', 'saving', 'complete']
  );
  const archive = zipFile(s.saved[0].blob);
  const rows = await s.unpack(archive);
  assert.equal(JSON.parse(decode(rows['page.snapshot.json'])).meta.id, s.id);
  assert(
    Object.keys(rows).some(name =>
      name.startsWith('assets/' + s.sourceId + '.')
    )
  );
  assert(!Object.keys(rows).some(name => name.startsWith('workspace/')));
  s.steps.length = 0;
  s.files.clear();
  const before = s.count();
  const imported = await s.receive(archive);
  assert.equal(imported.status, 'imported');
  assert.deepEqual(imported.warnings, ['extension-records']);
  assert.equal(imported.docIds.length, 1);
  const [id] = imported.docIds;
  assert.notEqual(id, s.id);
  assert.equal(s.count(), before + 1);
  assert.equal(s.reviews[1].kind, 'native-import');
  assert.equal(s.reviews[1].pages[0].id, id);
  const data = await s.content(id);
  const newRoot = data.find(row => row.flavour === 'affine:page');
  assert.notEqual(newRoot.id, root.id);
  assert.equal(newRoot.records.onPage, 'Page root');
  const line = data.find(row => row.text === 'Approved line');
  assert.notEqual(line.id, s.first);
  assert.equal(line.records.custom, 'داده');
  assert.equal(line.textRuns[0].attributes.bold, true);
  assert.equal(
    data.find(row => row.props.name === 'first.txt').props.sourceId,
    s.sourceId
  );
  assert.equal(decode(s.files.get(s.sourceId).data), 'نسخه محرمانه');
  assert.deepEqual(
    s.steps.map(step => step.phase),
    [
      'choosing',
      'checking',
      'reading',
      'review',
      'importing',
      'saving',
      'complete',
    ]
  );
  assert.equal(s.steps.at(-1).completed, s.steps.at(-1).total);
});

test('declining any format, cancelling the native picker or declining an import makes no change', async t => {
  const s = await setup(t, { native: false });
  const original = await s.ctx.docs.export(s.ws, s.id, { format: 'snapshot' });
  const zip = zipSync({
    'note.snapshot.json': new Uint8Array(await original.data.arrayBuffer()),
    ...Object.fromEntries(
      await Promise.all(
        original.assets.map(async file => [
          file.path,
          new Uint8Array(await file.blob.arrayBuffer()),
        ])
      )
    ),
  });
  s.control.confirm = () => false;
  const before = s.count();
  for (const format of ['print', 'pdf', 'png', 'archive'])
    assert.deepEqual(await s.send(format), cancelled);
  assert.deepEqual(
    s.reviews.map(row => row.format),
    ['print', 'pdf', 'png', 'archive']
  );
  assert.deepEqual(await s.receive(), cancelled);
  assert.equal(s.reviews.length, 4);
  assert.deepEqual(await s.receive(zipFile(zip)), cancelled);
  assert.equal(s.reviews.length, 5);
  assert.equal(s.count(), before);
  assert.equal(s.saved.length, 0);
  assert.equal(document.querySelector('input[type=file]'), null);
});

test('unknown options, ungranted access, unavailable native printing and missing assets fail without exporting', async t => {
  const s = await setup(t);
  await assert.rejects(s.send('html'), invalid);
  await assert.rejects(s.send('archive', { path: '/ignore' }), invalid);
  await assert.rejects(s.receive(undefined, { data: 'ignore' }), invalid);
  await assert.rejects(s.send('print'), { code: 'unavailable' });
  for (const grant of [give, read, storage]) {
    s.grant(grant, false);
    await assert.rejects(s.send(), denied);
    s.grant(grant, true);
  }
  for (const grant of [take, write]) {
    s.grant(grant, false);
    await assert.rejects(s.receive(), denied);
    s.grant(grant, true);
  }
  assert.equal(s.reviews.length, 0);
  s.files.clear();
  await assert.rejects(s.send(), { code: 'not_downloaded' });
  assert.equal(s.saved.length, 0);
});

test('fresh cloud copy permission is required and rechecked immediately before releasing bytes', async t => {
  const s = await setup(t, { cloud: true, asset: false });
  const checks = [];
  s.binding.permission = async (_, action, id, mode) => {
    checks.push({ action, id, mode });
    s.binding.accessChanged.emit();
    return true;
  };
  await s.send();
  assert(checks.length >= 2);
  for (const check of checks)
    assert.deepEqual(check, { action: 'Doc_Copy', id: s.id, mode: 'fresh' });
  s.binding.permission = async () => false;
  await assert.rejects(s.send(), denied);
  s.binding.permission = async () => undefined;
  await assert.rejects(s.send(), { code: 'offline' });
  s.binding.permission = async () => true;
  s.control.progress = ({ phase }) => {
    if (phase === 'saving') s.binding.permission = async () => false;
  };
  await assert.rejects(s.send(), denied);
  assert.equal(s.saved.length, 1);
  s.visible.delete(s.id);
  await assert.rejects(s.send(), denied);
  assert.equal(s.saved.length, 1);
});

test('superseding the note, grant or account during review invalidates approval and retries require another decision', async t => {
  for (const reason of ['body', 'grant', 'account', 'access', 'abort']) {
    const s = await setup(t, { cloud: true });
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    const controller = new AbortController();
    s.control.confirm = () => {
      arrived.resolve();
      return release.promise;
    };
    const pending = s.send('archive', { signal: controller.signal });
    await arrived.promise;
    await assert.rejects(s.send(), { code: 'busy' });
    if (reason === 'body')
      s.text(s.id).get(s.first).get('prop:text').insert(0, 'new');
    if (reason === 'grant') {
      s.grant(give, false);
      s.grant(give, true);
    }
    if (reason === 'account') {
      s.server.account$.next({ id: 'bob' });
      s.server.account$.next({ id: 'alice' });
    }
    if (reason === 'access') s.binding.invalidate(s.id, 'access');
    if (reason === 'abort') controller.abort();
    release.resolve(true);
    await assert.rejects(pending, reason === 'body' ? stale : undefined);
    assert.equal(s.saved.length, 0, reason);
    assert(s.reviews[0].signal.aborted);
    if (reason !== 'account') {
      s.control.confirm = () => false;
      assert.deepEqual(await s.send(), cancelled);
      assert.equal(s.reviews.length, 2);
    }
  }
});

test('native MIME punctuation imports and the host emits a safe extension while preserving the original type', async t => {
  const s = await setup(t);
  const original = s.files.get(s.sourceId);
  for (const mime of [
    'text/plain;charset=utf-8',
    'audio/x-m4a',
    'application/vnd.example.test+json',
  ]) {
    s.files.set(s.sourceId, { ...original, mime });
    const rows = await s.unpack(await s.archive());
    const path = 'assets/' + s.sourceId + '.bin';
    assert(rows[path], Object.keys(rows).join(', '));
    assert.equal(
      JSON.parse(decode(rows['asset-types.json']))[s.sourceId],
      mime
    );
    s.files.clear();
    assert.equal((await s.receive(zipFile(zipSync(rows)))).status, 'imported');
    assert.equal(s.files.get(s.sourceId).mime, mime);
    rows['assets/' + s.sourceId + '.' + mime.split('/')[1]] = rows[path];
    delete rows[path];
    s.files.clear();
    assert.equal((await s.receive(zipFile(zipSync(rows)))).status, 'imported');
    assert.equal(s.files.get(s.sourceId).mime, mime);
  }
});

test('reject damaged, duplicated, oversized and incomplete archives before review or any imported notes', async t => {
  const s = await setup(t);
  const original = await s.archive();
  const rows = await s.unpack(original);
  const bytes = new Uint8Array(await original.arrayBuffer());
  const missing = { ...rows };
  const asset = Object.keys(rows).find(name => name.startsWith('assets/'));
  delete missing[asset];
  const snapshot = rows['page.snapshot.json'];
  const borked = bytes.slice();
  const header = new DataView(borked.buffer);
  const offset = header.getUint32(borked.length - 6, true);
  header.setUint32(offset + 16, header.getUint32(offset + 16, true) ^ 1, true);
  const before = s.count();
  const empty = new Uint8Array();
  s.files.clear();
  for (const data of [
    empty,
    bytes.subarray(0, bytes.length - 4),
    borked,
    zipSync({ 'page.snapshot.json': empty }),
    zipSync({ ...rows, '1.snapshot.json': snapshot }),
    zipSync({ ...rows, '../outside.snapshot.json': snapshot }),
    zipSync({ ...rows, [asset]: new Uint8Array([0]) }),
    zipSync(missing),
    zipSync({ ...rows, 'asset-types.json': empty }),
    zipSync({ ...rows, 'compatibility/not-a-notice.snapshot.json': snapshot }),
    zipSync({ ...rows, 'unrecognized.md': empty }),
  ]) {
    await assert.rejects(s.receive(zipFile(data)), invalid);
  }
  header.setUint32(offset + 24, 8 * 1024 * 1024 + 1, true);
  await assert.rejects(s.receive(zipFile(borked)), { code: 'limit' });
  assert.equal(s.count(), before);
  assert.equal(s.files.size, 0);
  assert.equal(s.reviews.length, 1);
});

test('multiple imported notes remap their linked text and block targets while skipping workspace-wide changes', async t => {
  const s = await setup(t);
  const rows = await s.unpack(await s.archive());
  const name = 'page.snapshot.json';
  const page = JSON.parse(decode(rows[name]));
  const second = structuredClone(page);
  second.meta.id = 'second-page';
  second.meta.title = 'Second page';
  const note = page.blocks.children.find(
    block => block.flavour === 'affine:note'
  );
  const first = note.children.find(block => block.id === s.first);
  first.props.text.delta.push({
    insert: ' ',
    attributes: {
      reference: {
        type: 'LinkedPage',
        pageId: second.meta.id,
        params: { mode: 'page', blockIds: [s.first] },
      },
    },
  });
  const encode = value => new TextEncoder().encode(JSON.stringify(value));
  const archive = zipFile(
    zipSync({
      ...rows,
      [name]: encode(page),
      'Second.snapshot.json': encode(second),
      'workspace/plugins.json': encode({ unrelated: 'ignored' }),
    })
  );
  const outcome = await s.receive(archive);
  assert.equal(outcome.status, 'imported');
  assert(outcome.warnings.includes('workspace-data-skipped'));
  const [a, b] = outcome.docIds;
  assert.equal(outcome.docIds.length, 2);
  assert.deepEqual(
    s.reviews[1].pages.map(p => p.id),
    [a, b]
  );
  assert.equal(s.reviews[1].files, 1);
  const line = (await s.content(a)).find(row =>
    row.text.startsWith('Approved line')
  );
  const target = (await s.content(b)).find(row => row.text === 'Approved line');
  const ref = s.text(a).get(line.id).get('prop:text').toDelta().at(-1)
    .attributes.reference;
  assert.equal(ref.pageId, b);
  assert.deepEqual(ref.params.blockIds, [target.id]);
  assert.notEqual(target.id, s.first);
  assert.notEqual(target.id, line.id);
});

test('a targeted cloud revocation overtaking linked copy checks expires even a closed page', async t => {
  const s = await setup(t, { cloud: true, asset: false });
  const target = await s.ctx.docs.create(s.ws, { title: 'Linked' });
  s.visible.add(target);
  s.text(s.id)
    .get(s.first)
    .get('prop:text')
    .insert(0, ' ', {
      reference: { type: 'LinkedPage', pageId: target },
    });
  s.binding.set(s.workspace, target);
  const checked = Promise.withResolvers(),
    release = Promise.withResolvers();
  let final = false;
  s.control.progress = ({ phase }) => {
    if (phase === 'saving') final = true;
  };
  s.binding.permission = async (_, action, key) => {
    if (final && action === 'Doc_Copy' && key === target) {
      checked.resolve();
      await release.promise;
    }
    return true;
  };
  const notices = s.topic('doc.grants.changed');
  const listeners = notices.observers.length;
  const pending = s.send();
  await checked.promise;
  assert(notices.observers.length > listeners);
  notices.next({});
  release.resolve();
  await assert.rejects(pending, denied);
  assert.equal(notices.observers.length, listeners);
  assert.equal(s.saved.length, 0);
});

test('ordinary workspace notices revalidate cloud permissions and a continuous notice stream has a bound', async t => {
  const s = await setup(t, { cloud: true, asset: false });
  const notices = s.topic('workspace.access.changed');
  let checks = 0;
  let always = false;
  s.binding.permission = async (_, action) => {
    if (action === 'Doc_Copy' && (++checks === 1 || always)) notices.next({});
    return true;
  };
  assert.equal((await s.send()).status, 'saved');
  assert(checks > 1);
  checks = 0;
  always = true;
  await assert.rejects(s.send(), { code: 'busy' });
  assert.equal(checks, 8);
  assert.equal(s.saved.length, 1);
});

test('abort before storage, create permission denial, and a grant change never publish an imported note', async t => {
  const s = await setup(t, { cloud: true });
  const archive = await s.archive();
  s.files.clear();
  const count = s.count();
  for (const reason of ['abort', 'create', 'grant']) {
    const stop = new AbortController();
    s.binding.permission = async () => true;
    s.control.progress = ({ phase }) => {
      if (phase !== 'saving') return;
      if (reason === 'abort') stop.abort();
      if (reason === 'create')
        s.binding.permission = async (_, action) =>
          action !== 'Workspace_CreateDoc';
      if (reason === 'grant') s.grant(storage, false);
    };
    await assert.rejects(
      s.receive(archive, { signal: stop.signal }),
      reason === 'abort' ? { name: 'AbortError' } : denied
    );
    assert.equal(s.count(), count);
    assert.equal(s.files.size, 0);
    if (reason === 'grant') s.grant(storage, true);
  }
  s.control.progress = () => {};
  s.binding.permission = async () => true;
  assert.equal((await s.receive(archive)).status, 'imported');
  assert.equal(s.files.size, 1);
});
