import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { Window } from 'happy-dom';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const read = 'notes.read';
const pdf = 'pdf.read';
const write = 'workspace.write';
const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const area = { x: 40, y: 80, width: 200, height: 24 };
const note = {
  id: 'passage',
  text: 'نمونه <script>test</script>',
  region: area,
  color: 'green',
};
const { Text } = app.modules['@blocksuite/affine/store'];

async function setup(t, cloud = false) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities: [read, pdf, write] },
  });
  const { ctx, host, ws, workspace, server } = page;
  const { binding } = host;
  const { docs, pdf: api } = ctx;
  const id = await docs.create(ws, {
    title: 'Reading',
    blocks: [{ flavour: 'affine:paragraph', text: 'Surrounding note' }],
  });
  const visible = new Set([id]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => visible.has(k)).toSorted(),
    hasMore: false,
  });
  const store = workspace.docCollection.docs.get(id).getStore({ id }).load();
  const parent = store.getModelsByFlavour('affine:note')[0];
  const blockId = store.addBlock(
    'affine:attachment',
    { type: 'application/pdf', name: 'one.pdf', sourceId: 'one', size: 200 },
    parent
  );
  const model = store.getModelById(blockId);
  binding.set(workspace, id);
  binding.editor = body =>
    body === store.spaceDoc ? { store, Text } : undefined;
  t.after(binding.attach(store.spaceDoc, store.history.undoManager));
  const win = new Window();
  t.after(() => win.close());
  const { document, DOMRect } = win;
  const pages = Array.from({ length: 3 }, () => ({ width: 600, height: 800 }));
  function open(kind = 'viewer', blobId = 'one') {
    const root = document.createElement('div');
    document.body.append(root);
    root.getBoundingClientRect = () => new DOMRect(10, 20, 300, 400);
    function frame(index, box = root.getBoundingClientRect()) {
      const row = document.createElement('div');
      const text = document.createElement('div');
      text.dataset.affinePdfText = index === 2 ? 'unavailable' : 'ready';
      text.textContent = 'Selected words';
      const layer = document.createElement('div');
      layer.dataset.affinePdfAnnotations = String(index);
      layer.getBoundingClientRect = () => box;
      row.append(document.createElement('canvas'), text, layer);
      return row;
    }
    const paint = index => root.replaceChildren(frame(index));
    paint(0);
    const connection = {
      kind,
      blobId,
      model,
      root,
      pages,
      viewport: () => root,
      go: paint,
    };
    const close = app.registerPDF(host, connection);
    t.after(close);
    return { root, close, paint, frame, connection };
  }
  const viewer = open();
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  const views = opts => api.views(ws, id, blockId, opts);
  const target = async (index = 0) => ({
    blockId,
    viewerId: (await views())[index].viewerId,
    page: 0,
  });
  const reveal = (at, opts) => api.reveal(ws, id, at, opts);
  const annotations = at => api.annotations(ws, id, at);
  const add = (at, fields = {}, opts) =>
    api.annotate(ws, id, { ...at, ...note, ...fields }, opts);
  const remove = ({ blockId, viewerId }, annotation) =>
    api.removeAnnotation(ws, id, { blockId, viewerId, annotation });
  return {
    ...page,
    ...viewer,
    id,
    blockId,
    store,
    visible,
    model,
    binding,
    open,
    document,
    DOMRect,
    grant,
    views,
    target,
    reveal,
    annotations,
    add,
    remove,
  };
}

test('PDF views isolate panes, page units, supported text selections and the exact attachment', async t => {
  const s = await setup(t);
  const { root, views, document, DOMRect } = s;
  assert(s.ctx.env.supports('pdf-interaction'));
  const [first] = await views();
  assert.deepEqual(first, {
    blockId: s.blockId,
    viewerId: first.viewerId,
    kind: 'viewer',
    blobId: 'one',
    page: 0,
    pageCount: 3,
    width: 600,
    height: 800,
    visible: { x: 0, y: 0, width: 600, height: 800 },
    textLayer: 'ready',
    selection: null,
  });
  const other = s.open('embedded');
  const range = document.createRange();
  range.selectNodeContents(root.querySelector('[data-affine-pdf-text]'));
  range.getBoundingClientRect = () => new DOMRect(30, 60, 100, 12);
  document.getSelection().addRange(range);
  const [a, b] = await views();
  assert.deepEqual(a.selection, { text: 'Selected words', region: area });
  assert.equal(a.viewerId, first.viewerId);
  assert.notEqual(a.viewerId, b.viewerId);
  assert.equal(b.selection, null);
  assert.equal(b.textLayer, 'unavailable');
  assert.equal(b.kind, 'embedded');
  range.setEndAfter(other.root);
  assert.equal((await views())[0].selection, null);
  document.getSelection().removeAllRanges();
  root.setAttribute('hidden', '');
  assert.deepEqual(await views(), [b]);
  other.close();
  assert.deepEqual(await views(), []);
  root.removeAttribute('hidden');
  const target = await s.target();
  await assert.rejects(
    s.annotations({ ...target, blockId: 'different' }),
    stale
  );
  await assert.rejects(s.reveal({ ...target, viewerId: b.viewerId }), stale);
});

test('selection on a partially visible page takes priority without including adjacent pages or long ranges', async t => {
  const s = await setup(t);
  const { root, frame, document, DOMRect, views } = s;
  const second = frame(1, new DOMRect(10, 360, 300, 400));
  root.append(second);
  assert.equal((await views())[0].page, 0);
  const range = document.createRange();
  const content = second.querySelector('[data-affine-pdf-text]');
  range.selectNodeContents(content);
  range.getBoundingClientRect = () => new DOMRect(30, 364, 30, 18);
  document.getSelection().addRange(range);
  const [state] = await views();
  assert.equal(state.page, 1);
  assert.equal(state.selection.text, 'Selected words');
  assert.equal(state.visible.height, 120);
  content.textContent = 'x'.repeat(4097);
  range.selectNodeContents(content);
  await assert.rejects(views(), { code: 'limit' });
});

test('PDF annotations are plain text, reversible in native history, durable across remount and safely retryable', async t => {
  const s = await setup(t);
  const at = await s.target();
  s.store.history.undoManager.stopCapturing();
  const saved = await s.add(at);
  assert.deepEqual(await s.add(at), saved);
  await assert.rejects(s.add(at, { text: 'changed' }), { code: 'conflict' });
  assert.deepEqual(await s.annotations(at), [saved]);
  const menu = s.root.querySelector('[data-pdf-notes] details');
  assert(menu);
  assert.equal(menu.querySelector('[role=note] div').textContent, note.text);
  assert.equal(menu.querySelector('script'), null);
  assert.equal(
    s.root.querySelector('[data-pdf-highlight]').style.pointerEvents,
    'none'
  );
  menu.open = true;
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(menu.open, false);
  s.store.undo();
  assert.deepEqual(await s.annotations(at), []);
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  s.store.redo();
  assert.deepEqual(await s.annotations(at), [saved]);
  s.close();
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  const next = s.open();
  const again = await s.target();
  assert.notEqual(again.viewerId, at.viewerId);
  assert(next.root.querySelector('[data-pdf-notes]'));
  await assert.rejects(
    s.remove(again, { ...saved, version: crypto.randomUUID() }),
    stale
  );
  assert.deepEqual(await s.remove(again, saved), { status: 'removed' });
  assert.deepEqual(await s.remove(again, saved), { status: 'absent' });
  const replacement = await s.add(again);
  assert.notEqual(replacement.version, saved.version);
  await assert.rejects(s.remove(again, saved), stale);
  assert.deepEqual(await s.annotations(again), [replacement]);
});

test('viewer navigation and region feedback are scoped to a painted page, isolated from other viewers', async t => {
  const s = await setup(t);
  const embed = s.open('embedded');
  const at = await s.target();
  const another = await s.target(1);
  const second = { ...at, page: 1 };
  const shown = await s.reveal({ ...second, region: area });
  assert.equal(shown.page, 1);
  assert(s.root.querySelector('[data-pdf-region]'));
  assert.equal(embed.root.querySelector('[data-pdf-region]'), null);
  await assert.rejects(s.add(at), stale);
  const saved = await s.add(second);
  assert.deepEqual(await s.annotations({ ...another, page: 1 }), [saved]);
  const blank = await s.reveal({ ...at, page: 2 });
  assert.equal(blank.textLayer, 'unavailable');
  assert.equal(blank.selection, null);
  assert.equal(s.root.querySelector('[data-pdf-region]'), null);
  await assert.rejects(s.remove(at, saved), stale);
  assert.equal((await s.reveal({ ...another, page: 1 })).kind, 'embedded');
  assert(embed.root.querySelector('[data-pdf-notes]'));
  assert.deepEqual(
    (await s.views()).map(view => view.page),
    [2, 1]
  );
});

test('malformed targets, unbounded notes, hidden viewers and replaced attachments cannot change a PDF record', async t => {
  const s = await setup(t);
  const at = await s.target();
  for (const fields of [
    { page: -1 },
    { page: 3 },
    { page: 0.5 },
    { region: { ...area, x: NaN } },
    { region: { ...area, width: 700 } },
    { region: { ...area, height: 0 } },
    { extra: true },
  ])
    await assert.rejects(s.reveal({ ...at, ...fields }), invalid);
  for (const fields of [
    { id: 'bad key' },
    { text: '\u202e' },
    { text: ' ' },
    { text: 'a'.repeat(513) },
    { text: 'two\nlines' },
    { region: { ...area, x: 500 } },
    { color: 'url(?)' },
  ])
    await assert.rejects(s.add(at, fields), invalid);
  assert.deepEqual(await s.annotations(at), []);
  await s.add(at);
  s.root.setAttribute('inert', '');
  await assert.rejects(s.add(at, { id: 'different' }), stale);
  s.root.removeAttribute('inert');
  s.store.updateBlock(s.blockId, { sourceId: 'two' });
  await assert.rejects(s.annotations(at), stale);
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  assert.deepEqual(await s.views(), []);
  s.open('viewer', 'two');
  assert.deepEqual(await s.annotations(await s.target()), []);
});

test('cancelled, superseded or closed navigation cannot position a later page', async t => {
  const s = await setup(t);
  const at = await s.target();
  const controller = new AbortController();
  const aborted = Promise.withResolvers();
  s.connection.go = () => aborted.resolve();
  const task = s.reveal(
    { ...at, page: 1, region: area },
    { signal: controller.signal }
  );
  await aborted.promise;
  controller.abort();
  await assert.rejects(task, { name: 'AbortError' });
  const delayed = Promise.withResolvers();
  s.connection.go = index => (index === 1 ? delayed.resolve() : s.paint(index));
  const earlier = s.reveal({ ...at, page: 1, region: area });
  await delayed.promise;
  const rejected = assert.rejects(earlier, stale);
  await s.reveal({ ...at, page: 2 });
  await rejected;
  const closing = Promise.withResolvers();
  s.connection.go = () => closing.resolve();
  const last = s.reveal({ ...at, page: 1, region: area });
  await closing.promise;
  s.close();
  await assert.rejects(last);
  s.paint(1);
  assert.equal(s.root.querySelector('[data-pdf-region]'), null);
});

test('both read grants are mandatory, writing is a separate grant and read revocation expires prior viewer IDs', async t => {
  const s = await setup(t);
  const at = await s.target();
  const saved = await s.add(at);
  s.grant(write, false);
  await assert.rejects(s.remove(at, saved), denied);
  assert.deepEqual(await s.annotations(at), [saved]);
  for (const grant of [pdf, read]) {
    const current = await s.target();
    await s.reveal({ ...current, region: area });
    s.grant(grant, false);
    await assert.rejects(s.views(), denied);
    assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
    assert.equal(s.root.querySelector('[data-pdf-region]'), null);
    s.grant(grant, true);
    await assert.rejects(s.annotations(current), stale);
    assert.deepEqual(await s.annotations(await s.target()), [saved]);
  }
});

test('cloud permission, account and role changes end access to already drawn and pending annotations', async t => {
  const s = await setup(t, true);
  const at = await s.target();
  const checks = [];
  s.binding.permission = async (_, right, id, mode) => {
    checks.push({ right, id, mode });
    return false;
  };
  await assert.rejects(s.add(at), denied);
  assert.deepEqual(checks, [{ right: 'Doc_Update', id: s.id, mode: 'fresh' }]);
  s.binding.permission = async () => true;
  const saved = await s.add(at);
  const grants = s.topic('doc.grants.changed');
  assert(grants.observed);
  s.visible.delete(s.id);
  grants.next({});
  await setImmediate();
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  assert(!grants.observed);
  await assert.rejects(s.views(), denied);
  s.visible.add(s.id);
  const current = await s.target();
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers();
  s.binding.permission = async () => {
    arrived.resolve();
    return release.promise;
  };
  const pending = s.remove(current, saved);
  await arrived.promise;
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  release.resolve(true);
  await assert.rejects(pending);
  assert(!grants.observed);
  await assert.rejects(s.annotations(current), stale);
  assert.deepEqual(await s.annotations(await s.target()), [saved]);
  s.host.entries.get(plugin).lifetime.dispose();
  await setImmediate();
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  assert(!grants.observed);
});

test('a late role result cannot authorize a hidden, closed, replaced or no longer visible page', async t => {
  for (const reason of [
    'hidden',
    'closed',
    'replaced',
    'scroll',
    'grant',
    'abort',
  ]) {
    const s = await setup(t, true);
    const at = await s.target();
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    const controller = new AbortController();
    s.binding.permission = async () => {
      arrived.resolve();
      return release.promise;
    };
    const pending = s.add(at, {}, { signal: controller.signal });
    await arrived.promise;
    if (reason === 'hidden') s.root.setAttribute('aria-hidden', 'true');
    if (reason === 'closed') s.close();
    if (reason === 'replaced')
      s.store.updateBlock(s.blockId, { sourceId: 'other' });
    if (reason === 'scroll') s.paint(2);
    if (reason === 'grant') s.grant(pdf, false);
    if (reason === 'abort') controller.abort();
    release.resolve(true);
    await assert.rejects(pending);
    assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
    const doc = await s.ctx.docs.get(s.ws, s.id);
    try {
      assert.equal(
        doc.records(s.blockId).get('pdf:3:one:0:passage'),
        undefined
      );
    } finally {
      doc.dispose();
    }
  }
});

test('two peers at 63 notes retain both additions on sync and can remove exact records even after overflow', async t => {
  const s = await setup(t);
  const at = await s.target();
  const saved = await s.add(at);
  const body = s.store.spaceDoc;
  const root = 'ext:' + plugin + ':' + s.blockId;
  const records = body.getMap(root);
  const prefix = 'pdf:3:one:0:';
  body.transact(() => {
    for (let i = 1; i < 63; i++)
      records.set(prefix + i, {
        ...saved,
        id: String(i),
        version: crypto.randomUUID(),
      });
  });
  assert.equal((await s.annotations(at)).length, 63);
  const base = Y.encodeStateAsUpdate(body);
  const vector = Y.encodeStateVector(body);
  const updates = ['left', 'right'].map(id => {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, base);
    peer
      .getMap(root)
      .set(prefix + id, { ...saved, id, version: crypto.randomUUID() });
    const update = Y.encodeStateAsUpdate(peer, vector);
    peer.destroy();
    return update;
  });
  for (const update of updates) Y.applyUpdate(body, update);
  const merged = await s.annotations(at);
  assert.equal(merged.length, 65);
  assert.equal(s.root.querySelectorAll('[data-pdf-highlight]').length, 65);
  assert.deepEqual(await s.add(at), saved);
  await assert.rejects(s.add(at, { id: 'full' }), { code: 'limit' });
  const next = { ...at, page: 1 };
  await s.reveal(next);
  const second = await s.add(next);
  assert.deepEqual(await s.annotations(next), [second]);
  await s.reveal(at);
  for (const key of ['left', 'right']) {
    assert.equal(
      (
        await s.remove(
          at,
          merged.find(row => row.id === key)
        )
      ).status,
      'removed'
    );
  }
  assert.equal((await s.annotations(at)).length, 63);
  const more = await s.add(at, { id: 'full' });
  assert.equal(more.id, 'full');
  assert.deepEqual(await s.annotations(next), [second]);
});

test('the 8193rd block record is refused locally and exact recovery stays possible beyond both read bounds', async t => {
  const s = await setup(t);
  const at = await s.target();
  const body = s.store.spaceDoc;
  const records = body.getMap('ext:' + plugin + ':' + s.blockId);
  body.transact(() => {
    for (let i = 0; i < 8191; i++) records.set('other' + i, true);
  });
  const saved = await s.add(at);
  assert.equal(records.size, 8192);
  await assert.rejects(s.add(at, { id: 'overflow' }), { code: 'limit' });
  assert.equal(records.size, 8192);
  const last = { ...saved, id: 'last', version: crypto.randomUUID() };
  body.transact(() => {
    for (let i = 0; i < 130; i++)
      records.set('pdf:3:one:0:' + i, {
        ...saved,
        id: String(i),
        version: crypto.randomUUID(),
      });
    records.set('pdf:3:one:0:last', last);
  });
  assert.equal((await s.annotations(at)).length, 128);
  assert.deepEqual(await s.add(at, { id: 'last' }), last);
  assert.equal((await s.remove(at, last)).status, 'removed');
  assert.equal(records.has('pdf:3:one:0:last'), false);
  assert.equal((await s.remove(at, saved)).status, 'removed');
});

test('revealing a region in a clipped embedded page scrolls the note and verifies the result', async t => {
  const s = await setup(t);
  const embedded = s.open('embedded');
  const at = await s.target(1);
  const win = s.document.defaultView;
  let y = win.innerHeight - 60;
  const bounds = () => new s.DOMRect(10, y, 300, 400);
  embedded.root.getBoundingClientRect = bounds;
  embedded.connection.go = () => {};
  embedded.root.querySelector(
    '[data-affine-pdf-annotations]'
  ).getBoundingClientRect = bounds;
  const request = { ...at, region: { ...area, y: 720 } };
  let scrolled = false;
  win.HTMLElement.prototype.scrollIntoView = () => {
    scrolled = true;
  };
  await assert.rejects(s.reveal(request), { code: 'unavailable' });
  assert(scrolled);
  assert.equal(embedded.root.querySelector('[data-pdf-region]'), null);
  win.HTMLElement.prototype.scrollIntoView = () => {
    y = 20;
  };
  const shown = await s.reveal(request);
  assert.equal(shown.visible.height, 800);
  assert(embedded.root.querySelector('[data-pdf-region]'));
});

test('access invalidation covers handle acquisition, pending role checks and an immediately restored mode', async t => {
  const s = await setup(t, true);
  let queries = 0;
  s.server.before = name => {
    if (name === 'workspace.documents.page' && ++queries === 2)
      s.binding.invalidate(s.id, 'access');
  };
  await assert.rejects(s.views(), stale);
  assert(!s.topic('doc.grants.changed').observed);
  s.server.before = undefined;
  for (const reason of ['access', 'mode', 'notice']) {
    const at = await s.target();
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    s.binding.permission = async () => {
      arrived.resolve();
      return release.promise;
    };
    const pending = s.add(at);
    await arrived.promise;
    if (reason === 'access') s.binding.invalidate(s.id, 'access');
    if (reason === 'mode') {
      s.binding.readOnly = true;
      s.binding.readOnly = false;
    }
    if (reason === 'notice') s.topic('doc.grants.changed').next({});
    release.resolve(true);
    await assert.rejects(pending);
    assert.deepEqual(await s.annotations(await s.target()), []);
  }
});

test('workspace upload notices hide marks pending fresh visibility and keep the open viewer after approval', async t => {
  const s = await setup(t, true);
  const at = await s.target();
  const saved = await s.add(at);
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers();
  s.server.before = async name => {
    if (name === 'workspace.documents.page') {
      arrived.resolve();
      await release.promise;
    }
  };
  s.topic('workspace.access.changed').next({});
  await arrived.promise;
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  release.resolve();
  assert.deepEqual(await s.annotations(at), [saved]);
  assert.deepEqual(await s.target(), at);
  assert(s.root.querySelector('[data-pdf-notes]'));
});

test('continuous workspace notifications cannot keep a PDF read or its subscriptions alive indefinitely', async t => {
  const s = await setup(t, true);
  const notices = s.topic('workspace.access.changed');
  let invalidations = 0;
  s.server.before = name => {
    if (name === 'workspace.documents.page' && notices.observed) {
      invalidations++;
      notices.next({});
    }
  };
  await assert.rejects(s.views(), { code: 'busy' });
  assert.equal(invalidations, 8);
  assert(!notices.observed);
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  s.server.before = undefined;
  assert.equal((await s.views()).length, 1);
});

test('extension overlay markup is excluded from page positioning and annotation rendering', async t => {
  const s = await setup(t);
  const slot = s.document.createElement('div');
  slot.className = 'affine-ext-slot';
  slot.append(s.frame(2));
  s.root.prepend(slot);
  const at = await s.target();
  assert.equal((await s.views())[0].page, 0);
  await s.add(at);
  assert.equal(slot.querySelector('[data-pdf-notes]'), null);
  s.root
    .querySelector('[data-affine-pdf-annotations="0"]')
    .parentElement.querySelector('canvas')
    .remove();
  s.grant(pdf, false);
  await setImmediate();
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
});

test('a permitted cloud member can navigate a read-only viewer but cannot edit records until it is writable', async t => {
  const s = await setup(t, true);
  s.server.access.role = 'Collaborator';
  const at = await s.target();
  s.store.readonly = true;
  assert.equal((await s.reveal(at)).page, 0);
  await assert.rejects(s.add(at), { code: 'read_only' });
  assert.deepEqual(await s.annotations(at), []);
  s.store.readonly = false;
  const note = await s.add(at);
  s.store.readonly = true;
  await assert.rejects(s.remove(at, note), { code: 'read_only' });
  assert.deepEqual(await s.annotations(at), [note]);
  s.store.readonly = false;
  assert.equal((await s.remove(at, note)).status, 'removed');
});

test('a disconnected cloud subscription expires prior viewer IDs and reopens only with a fresh connected read', async t => {
  const s = await setup(t, true);
  const at = await s.target();
  const saved = await s.add(at);
  const original = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  let online = false;
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
  t.after(() => {
    if (original) Object.defineProperty(navigator, 'onLine', original);
    else delete navigator.onLine;
  });
  const updates = s.topic('doc.grants.changed');
  updates.error(new Error('Disconnected'));
  await setImmediate();
  assert.equal(s.root.querySelector('[data-pdf-notes]'), null);
  await assert.rejects(s.views(), { code: 'offline' });
  online = true;
  await assert.rejects(s.annotations(at), stale);
  // A failed subscription must end even when an SDK caller can reach the
  // catalog again. Replace the test transport to simulate a reconnect.
  const subscribe = s.server.realtime.subscribe;
  s.server.realtime.subscribe = name =>
    name === 'doc.grants.changed' ? s.topic('reconnected') : subscribe(name);
  const next = await s.target();
  assert.notEqual(next.viewerId, at.viewerId);
  assert.deepEqual(await s.annotations(next), [saved]);
});
