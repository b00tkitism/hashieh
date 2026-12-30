import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const denied = { code: 'permission_denied' };
const missing = { code: 'not_found' };
const invalid = { code: 'invalid' };
const unavailable = { code: 'unavailable' };
const stale = { code: 'stale' };
const closed = { code: 'closed' };

async function setup(t, cloud = false) {
  const files = new Map(),
    previews = [],
    opened = [],
    reads = [];
  const space = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities: [read, 'workspace.write', 'storage'] },
    engine: {
      blob: {
        registerSource: async () => {},
        unregisterSource: async () => {},
        set: async file => void files.set(file.key, file),
        get: async key => {
          reads.push(key);
          return files.get(key);
        },
      },
    },
  });
  const { ctx, ws, workspace, host, server } = space;
  const { binding } = host;
  binding.canvasTools = app.canvasTools;
  binding.openDoc = (docId, opts) => opened.push({ docId, ...opts });
  binding.openAttachment = async (docId, blockId, viewer, check, signal) => {
    check();
    signal.throwIfAborted();
    previews.push({ docId, blockId, viewer });
  };
  const id = await ctx.docs.create(ws, {
    title: 'Media',
    blocks: [{ flavour: 'affine:paragraph', text: 'Intro' }],
  });
  const visible = new Set([id]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => visible.has(id)).toSorted(),
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const note = doc.blocks().find(row => row.flavour === 'affine:note').id;
  const line = doc.blocks().find(row => row.flavour === 'affine:paragraph').id;
  const body = workspace.docCollection.docs.get(id).spaceDoc;
  const raw = key => body.getMap('blocks').get(key);
  const api = ctx.attachments;
  const source = async mime =>
    ctx.storage.blobs.put(new Blob([mime], { type: mime }));
  const [pdfKey, imageKey, audioKey, videoKey, textKey] = await Promise.all(
    [
      'application/pdf',
      'image/png',
      'audio/ogg',
      'video/mp4',
      'text/plain',
    ].map(source)
  );
  const file = (sourceId, name, embed = false) => ({
    flavour: 'affine:attachment',
    props: { sourceId, name, embed },
  });
  const ids = {};
  doc.transact(() => {
    ids.pdf = doc.insertBlock(note, file(pdfKey, 'گزارش.pdf'));
    ids.picture = doc.insertBlock(note, {
      flavour: 'affine:image',
      props: { sourceId: imageKey, caption: 'An image' },
    });
    ids.audio = doc.insertBlock(note, file(audioKey, 'bird.ogg', true));
    ids.video = doc.insertBlock(note, file(videoKey, 'video.mp4', true));
    ids.generic = doc.insertBlock(note, file(textKey, 'notes.txt'));
    ids.cover = doc.insertBlock(note, file(imageKey, 'cover.png'));
  });
  return {
    ...space,
    ...ids,
    doc,
    id,
    note,
    line,
    body,
    raw,
    api,
    visible,
    opened,
    previews,
    reads,
    pdfKey,
    binding,
    get: (key, options) => api.get(ws, id, key, options),
    open: (key, options) => api.open(ws, id, key, options),
    reveal: (key, options) => api.reveal(ws, id, key, options),
    grant: (cap, value) =>
      host.grants.set(host.entries.get(plugin), [cap], value),
    menu: key => app.attachmentItems(host, id, key, body),
  };
}

test('native preview returns bounded metadata without reading bytes, invoking export or changing the note', async t => {
  const {
    id,
    ws,
    pdf,
    picture,
    get,
    open,
    previews,
    reads,
    doc,
    binding,
    workspace,
    grant,
  } = await setup(t);
  const before = doc.blocks();
  grant('workspace.write', false);
  grant('storage', false);
  binding.set(workspace, id, true);
  const info = await get(pdf);
  assert.deepEqual(info, {
    workspaceId: ws.id,
    docId: id,
    blockId: pdf,
    version: info.version,
    flavour: 'affine:attachment',
    kind: 'pdf',
    viewer: 'pdf',
    mode: 'page',
    name: 'گزارش.pdf',
    mime: 'application/pdf',
    size: 15,
    ...(info.caption !== undefined && { caption: '' }),
  });
  assert(info.version);
  assert.deepEqual(await open(pdf, { expectedVersion: info.version }), info);
  const image = await open(picture);
  assert.equal(image.kind, 'image');
  assert.equal(image.flavour, 'affine:image');
  assert.equal(image.caption, 'An image');
  assert(!('sourceId' in image || 'url' in image));
  assert.deepEqual(previews, [
    { docId: id, blockId: pdf, viewer: 'pdf' },
    { docId: id, blockId: picture, viewer: 'image' },
  ]);
  assert.deepEqual(reads, []);
  assert.deepEqual(doc.blocks(), before);
});

test('inline native players reveal their source, files without a native preview never trigger downloads', async t => {
  const {
    id,
    api,
    video,
    audio,
    generic,
    cover,
    open,
    reveal,
    get,
    opened,
    previews,
    raw,
    menu,
  } = await setup(t);
  for (const [key, kind] of [
    [audio, 'audio'],
    [video, 'video'],
  ]) {
    const info = await open(key);
    assert.equal(info.kind, kind);
    assert.equal(info.viewer, 'inline');
    assert.deepEqual(opened.at(-1), { docId: id, blockId: key, mode: 'page' });
  }
  raw(audio).set('prop:embed', false);
  for (const key of [generic, cover, audio]) {
    assert.equal((await get(key)).viewer, 'none');
    await assert.rejects(open(key), unavailable);
    await reveal(key);
    assert.deepEqual(opened.at(-1), { docId: id, blockId: key, mode: 'page' });
  }
  assert.equal(previews.length, 0);
  assert.equal(opened.length, 5);
  const offered = [];
  api.registerAction({
    id: 'media',
    title: 'نوع پرونده',
    kinds: ['image', 'audio', 'video'],
    run: item => {
      offered.push(item.kind);
    },
  });
  assert.deepEqual(menu(generic), []);
  for (const key of [cover, audio, video]) await menu(key)[0].run();
  assert.deepEqual(offered, ['image', 'audio', 'video']);
});

test('reveal targets a direct whiteboard file or the enclosing whiteboard note', async t => {
  const { id, doc, pdfKey, opened, get, reveal } = await setup(t);
  let file, parent, child;
  const bounds = [80, 160, 300, 90];
  doc.transact(() => {
    file = doc.canvas.insertElement(doc, {
      kind: 'attachment',
      name: 'file.pdf',
      sourceId: pdfKey,
      bounds,
    });
    parent = doc.canvas.insertElement(doc, {
      kind: 'note',
      text: 'Content',
      bounds,
    });
    child = doc.insertBlock(parent, {
      flavour: 'affine:attachment',
      props: { sourceId: pdfKey, name: 'inside.pdf' },
    });
  });
  for (const [key, target] of [
    [file, file],
    [child, parent],
  ]) {
    assert.equal((await get(key)).mode, 'edgeless');
    await reveal(key);
    assert.deepEqual(opened.at(-1), {
      docId: id,
      blockId: target,
      mode: 'edgeless',
    });
  }
});

test('stale file and placement versions cannot be reused after a replacement or move', async t => {
  const { pdf, line, get, open, reveal, raw, doc, opened, previews } =
    await setup(t);
  const before = await get(pdf);
  doc.transact(() => doc.setText(line, 'Unrelated edit'));
  assert.equal((await get(pdf)).version, before.version);
  raw(pdf).set('prop:name', 'Another.pdf');
  assert.equal(raw(pdf).get('prop:name'), 'Another.pdf');
  raw(pdf).set('prop:name', before.name);
  await assert.rejects(open(pdf, { expectedVersion: before.version }), stale);
  const revision = await get(pdf);
  doc.transact(() => doc.moveBlock(pdf, line));
  await assert.rejects(
    reveal(pdf, { expectedVersion: revision.version }),
    stale
  );
  assert.equal(opened.length + previews.length, 0);
});

test('unsupported IDs, unknown options, missing viewers and ambiguous or detached blocks are refused', async t => {
  const { pdf, line, note, binding, get, open, reveal, raw } = await setup(t);
  await assert.rejects(get('../id'), invalid);
  await assert.rejects(get(line), missing);
  await assert.rejects(open(pdf, { path: '/tmp/test' }), invalid);
  await assert.rejects(reveal(pdf, { expectedVersion: '' }), invalid);
  binding.openAttachment = undefined;
  await assert.rejects(open(pdf), unavailable);
  binding.openDoc = undefined;
  await assert.rejects(reveal(pdf), unavailable);
  const extra = raw(line).get('sys:children');
  extra.push([pdf]);
  await assert.rejects(get(pdf), missing);
  extra.delete(0, 1);
  const original = raw(note).get('sys:children');
  original.delete(original.toArray().indexOf(pdf), 1);
  await assert.rejects(get(pdf), missing);
});

test('delayed navigation checks the same file, current account, access, signal and workspace again', async t => {
  const {
    ws,
    id,
    pdf,
    get,
    open,
    reveal,
    server,
    visible,
    previews,
    opened,
    raw,
    binding,
    workspace,
  } = await setup(t, true);
  const before = await get(pdf);
  binding.waitForNavigation = async () => {
    raw(pdf).set('prop:name', 'Replaced.pdf');
  };
  await assert.rejects(open(pdf), stale);
  const stop = new AbortController();
  binding.waitForNavigation = async () => stop.abort();
  await assert.rejects(reveal(pdf, { signal: stop.signal }), {
    name: 'AbortError',
  });
  binding.waitForNavigation = async () => {
    visible.delete(id);
  };
  await assert.rejects(open(pdf), denied);
  await assert.rejects(get(pdf), denied);
  visible.add(id);
  binding.waitForNavigation = async () => {
    server.account$.next({ id: 'bob' });
    server.account$.next({ id: 'alice' });
  };
  await assert.rejects(open(pdf), closed);
  binding.waitForNavigation = async () => {
    binding.set();
    binding.set(workspace);
  };
  await assert.rejects(reveal(pdf));
  assert.equal(binding.current.id, ws.id);
  assert.equal(opened.length + previews.length, 0);
  assert(before.version);
});

test('native actions filter types, receive fresh target metadata and disappear on disposal or grant loss', async t => {
  const { ws, id, pdf, picture, api, get, menu, grant, raw, line } =
    await setup(t);
  const hits = [];
  const action = {
    id: 'preview',
    title: 'نمایش منبع',
    kinds: ['pdf'],
    run: item => {
      hits.push(item);
    },
  };
  const sub = api.registerAction(action);
  assert.throws(() => api.registerAction(action), invalid);
  assert.deepEqual(menu(picture), []);
  assert.deepEqual(menu(line), []);
  const [first] = menu(pdf);
  assert.equal(first.title, 'نمایش منبع');
  assert.equal(hits.length, 0);
  await first.run();
  assert.deepEqual(hits, [await get(pdf)]);
  raw(pdf).set('prop:sourceId', 'replacement');
  await assert.rejects(first.run(), stale);
  const [second] = menu(pdf);
  sub.dispose();
  sub.dispose();
  await assert.rejects(second.run(), closed);
  assert.deepEqual(menu(pdf), []);
  api.registerAction(action);
  const [third] = menu(pdf);
  grant(read, false);
  assert.deepEqual(menu(pdf), []);
  await assert.rejects(api.get(ws, id, pdf), denied);
  assert.throws(() => api.registerAction(action), denied);
  grant(read, true);
  await assert.rejects(third.run());
  assert.deepEqual(menu(pdf), []);
  assert.equal(hits.length, 1);
});

test('each action checks cloud visibility and account changes, even when a previous menu stays open', async t => {
  const { api, menu, id, pdf, visible, server, host, body } = await setup(
    t,
    true
  );
  let hits = 0;
  api.registerAction({
    id: 'cut',
    title: 'Read details',
    run: () => {
      hits++;
    },
  });
  const [old] = menu(pdf);
  visible.delete(id);
  await assert.rejects(old.run(), denied);
  visible.add(id);
  server.account$.next({ id: 'bob' });
  server.account$.next({ id: 'alice' });
  await assert.rejects(old.run(), stale);
  assert.deepEqual(app.attachmentItems(host, id, pdf, {}), []);
  assert.deepEqual(app.attachmentItems(host, 'other', pdf, body), []);
  assert.equal(hits, 0);
  await menu(pdf)[0].run();
  assert.equal(hits, 1);
});

test('disposing a registration or disabling the extension aborts unfinished native menu actions', async t => {
  const { api, menu, pdf, host } = await setup(t);
  for (const disable of [false, true]) {
    const started = Promise.withResolvers();
    const sub = api.registerAction({
      id: 'watch',
      title: 'Watch file',
      run: async (_info, signal) => {
        started.resolve(signal);
        await new Promise(resolve =>
          signal.addEventListener('abort', resolve, { once: true })
        );
      },
    });
    const [item] = menu(pdf);
    const running = item.run();
    const rejected = assert.rejects(running);
    const signal = await started.promise;
    if (disable) await host.disable(host.entries.get(plugin));
    else sub.dispose();
    await rejected;
    assert.equal(signal.aborted, true);
    assert.deepEqual(menu(pdf), []);
  }
});

test('action labels, identifiers and registration counts are bounded before any UI is drawn', async t => {
  const { api, menu, pdf } = await setup(t);
  const action = { id: 'open', title: 'Open details', run: () => {} };
  for (const row of [
    { id: '' },
    { id: 'wrong id' },
    { title: '' },
    { title: 'a\u202eb' },
    { title: 'x'.repeat(101) },
    { title: 'x\ny' },
    { kinds: [] },
    { kinds: ['pdf', 'pdf'] },
    { kinds: ['unsupported'] },
    { run: null },
    { script: '' },
  ])
    assert.throws(() => api.registerAction({ ...action, ...row }), invalid);
  assert.deepEqual(menu(pdf), []);
  for (let i = 0; i < 16; i++)
    api.registerAction({ ...action, id: 'item' + i });
  assert.equal(menu(pdf).length, 16);
  assert.throws(() => api.registerAction(action), { code: 'limit' });
});

test('duplicating an attachment preserves its file name and produces an independent target version', async t => {
  const { api, id, ws, ctx, pdf, get } = await setup(t);
  const first = await get(pdf);
  const copy = await ctx.docs.duplicate(ws, id);
  const doc = await ctx.docs.get(ws, copy);
  t.after(() => doc.dispose());
  const block = doc.blocks().find(row => row.props.name === first.name);
  const info = await api.get(ws, copy, block.id);
  assert.equal(info.kind, first.kind);
  assert.equal(info.name, first.name);
  assert.notEqual(info.version, first.version);
  await assert.rejects(
    api.open(ws, copy, block.id, { expectedVersion: first.version }),
    stale
  );
});

test('a late cloud reply cannot disclose attachment metadata, invoke a menu action or open UI after invalidation', async t => {
  const {
    pdf,
    get,
    open,
    reveal,
    api,
    visible,
    id,
    binding,
    server,
    opened,
    previews,
    menu,
  } = await setup(t, true);
  let hits = 0;
  api.registerAction({
    id: 'checked',
    title: 'Inspect',
    run: () => {
      hits++;
    },
  });
  const catalog = server.catalog;
  for (const [at, action] of [
    [2, () => get(pdf)],
    [2, () => menu(pdf)[0].run()],
    [3, () => open(pdf)],
    [3, () => reveal(pdf)],
  ]) {
    visible.add(id);
    let requests = 0;
    server.catalog = (input, audience) => {
      const result = catalog(input, audience);
      if (++requests === at) {
        visible.delete(id);
        binding.accessChanged.emit();
      }
      return result;
    };
    await assert.rejects(action(), denied);
    assert(requests > at);
  }
  assert.equal(hits + opened.length + previews.length, 0);
});

test('native citation cards and files above the inline limit have no inline player', async t => {
  const { get, open, raw, audio, video, opened } = await setup(t);
  const old = await get(audio);
  raw(audio).set('prop:style', 'citation');
  raw(audio).set('prop:footnoteIdentifier', 'one');
  await assert.rejects(open(audio, { expectedVersion: old.version }), stale);
  assert.equal((await get(audio)).viewer, 'none');
  await assert.rejects(open(audio), unavailable);
  raw(audio).set('prop:footnoteIdentifier', null);
  assert.equal((await get(audio)).viewer, 'inline');
  const limit = 2 * 1024 * 1024 * 1024;
  raw(video).set('prop:size', limit);
  assert.equal((await get(video)).viewer, 'inline');
  raw(video).set('prop:size', limit + 1);
  assert.equal((await get(video)).viewer, 'none');
  await assert.rejects(open(video), unavailable);
  assert.deepEqual(opened, []);
});

test('only the requested preview mount may confirm opening, even beside a standalone PDF or after cycling images', async t => {
  const { body, pdf, picture } = await setup(t);
  const { mountAttachmentPreview, previewMounted } = app;
  const request = 'current-request';
  mountAttachmentPreview(body, pdf);
  assert.equal(previewMounted(body, pdf, request), false);
  const old = mountAttachmentPreview(body, pdf, 'old-request');
  assert.equal(previewMounted(body, pdf, request), false);
  const clear = mountAttachmentPreview(body, pdf, request);
  old();
  assert.equal(previewMounted(body, pdf, request), true);
  assert.equal(previewMounted({}, pdf, request), false);
  const next = mountAttachmentPreview(body, picture, request);
  clear();
  assert.equal(previewMounted(body, pdf, request), false);
  assert.equal(previewMounted(body, picture, request), true);
  next();
  assert.equal(previewMounted(body, picture, request), false);
});
