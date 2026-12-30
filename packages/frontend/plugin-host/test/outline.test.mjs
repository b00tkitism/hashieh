import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const write = 'workspace.write';
const heading = (level, text, children) => ({
  flavour: 'affine:paragraph',
  props: { type: 'h' + level },
  text,
  ...(children ? { children } : {}),
});
const paragraph = text => ({ flavour: 'affine:paragraph', text });
const content = [
  heading(1, 'آغاز'),
  paragraph('other text'),
  heading(3, 'Child'),
  heading(6, 'Deep'),
  heading(2, 'Second', [heading(4, 'Indented')]),
  {
    flavour: 'affine:list',
    props: { type: 'toggle' },
    text: 'folder',
    children: [heading(3, 'Folded')],
  },
  heading(1, 'Last'),
];
async function setup(
  t,
  { cloud = false, capabilities = [read, write], blocks = content } = {}
) {
  const space = await collaboration(t, {
    cloud,
    hostClass: app.Host,
    personal: true,
    manifest: { capabilities },
  });
  const { ctx, ws, server, host, workspace } = space;
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.toSorted(),
    hasMore: false,
  });
  const create = blocks => ctx.docs.create(ws, { title: 'فهرست', blocks });
  const id = capabilities.includes(write) ? await create(blocks) : 'note';
  const doc = workspace.docCollection.docs.get(id)?.spaceDoc;
  const source = doc?.getMap('blocks');
  const raw = text =>
    [...source.values()].find(block => String(block.get('prop:text')) === text);
  const api = ctx.outline;
  const page = opts => api.page(ws, id, opts);
  return {
    ...space,
    create,
    id,
    source,
    doc,
    raw,
    page,
    api,
    reveal: (ref, opts) => api.reveal(ws, id, ref, opts),
    current: opts => api.current(ws, id, opts),
    watch: (listener, opts) => api.watchCurrent(ws, id, listener, opts),
    activate: () => host.binding.set(workspace, id, true),
  };
}
test('page order, skipped levels, physical nesting and collapsed sections match live note content', async t => {
  const { ctx, raw, page, id, source } = await setup(t);
  assert(ctx.env.supports('document-outline'));
  raw('Child').set('prop:collapsed', true);
  raw('folder').set('prop:collapsed', true);
  const first = await page({ limit: 3 });
  const second = await page({ limit: 3, after: first.nextAfter });
  const last = await page({ limit: 3, after: second.nextAfter });
  const rows = [...first.items, ...second.items, ...last.items];
  const expected = [
    ['آغاز', 1, 0, null, false, false],
    ['Child', 3, 1, 0, true, false],
    ['Deep', 6, 2, 1, false, true],
    ['Second', 2, 1, 0, false, false],
    ['Indented', 4, 2, 3, false, false],
    ['Folded', 3, 2, 3, false, true],
    ['Last', 1, 0, null, false, false],
  ];
  assert.equal(first.items.length, 3);
  assert.equal(rows.length, expected.length);
  assert(!last.nextAfter);
  for (const [
    i,
    [text, level, depth, parent, collapsed, hidden],
  ] of expected.entries()) {
    const item = rows[i];
    assert.deepEqual(item, {
      id: raw(text).get('sys:id'),
      docId: id,
      level,
      text,
      depth,
      parentId: parent === null ? null : rows[parent].id,
      collapsed,
      hidden,
      truncated: false,
      version: rows[0].version,
    });
    assert(source.has(item.id));
  }
  assert.deepEqual(first.nextAfter, {
    id: rows[2].id,
    version: rows[2].version,
  });
  rows[0].text = 'corrupted by consumer';
  assert.equal((await page()).items[0].text, 'آغاز');
});

test('any body change invalidates a continuation or reveal even after reverting the edit', async t => {
  const { page, raw, reveal, host } = await setup(t);
  const first = await page({ limit: 2 });
  const text = raw('other text').get('prop:text');
  text.insert(0, 'x');
  text.delete(0, 1);
  let opened = false;
  host.binding.openDoc = () => {
    opened = true;
  };
  await assert.rejects(page({ after: first.nextAfter }), { code: 'stale' });
  await assert.rejects(reveal(first.items[1]), { code: 'stale' });
  assert.equal(opened, false);
  const again = await page();
  assert.notEqual(again.items[0].version, first.items[0].version);
  for (const invalid of [
    { limit: 0 },
    { limit: 101 },
    { limit: 1.2 },
    { after: {} },
    { extra: 1 },
  ]) {
    await assert.rejects(page(invalid), { code: 'invalid' });
  }
  await assert.rejects(page({ signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  await assert.rejects(
    reveal(again.items[0], { signal: AbortSignal.abort() }),
    { name: 'AbortError' }
  );
});

test('omit whiteboard-only notes and unreachable content, include blank headings and cap long text on code point boundaries', async t => {
  const { page, source, raw } = await setup(t, {
    blocks: [heading(1, ''), heading(3, 'x'.repeat(1023) + '🌸end')],
  });
  const { items } = await page();
  assert.equal(items.length, 2);
  assert.equal(items[0].text, '');
  assert.equal(items[1].text, 'x'.repeat(1023));
  assert(items[1].truncated);
  const note = [...source.values()].find(
    b => b.get('sys:flavour') === 'affine:note'
  );
  note.set('prop:displayMode', 'edgeless');
  assert.deepEqual((await page()).items, []);
  note.set('prop:displayMode', 'both');
  note.get('sys:children').delete(1, 1);
  assert(raw('x'.repeat(1023) + '🌸end'));
  assert.equal((await page()).items.length, 1);
});

test('continue an outline after an unopened note is unloaded and later read from disk', async t => {
  const first = await setup(t);
  const { id } = first;
  await first.engine.waitForUpdated();
  const second = await collaboration(t, {
    cloud: false,
    personal: true,
    name: first.ws.id,
    hostClass: app.Host,
    manifest: { capabilities: [read] },
  });
  const { ctx, ws, workspace } = second;
  await until(() => ctx.docs.list(ws).includes(id));
  const note = workspace.docCollection.docs.get(id);
  assert(!note.loaded);
  const initial = await ctx.outline.page(ws, id, { limit: 2 });
  const temporary = note.spaceDoc;
  assert(note.loaded);
  for (let i = 0; i < 150 && note.loaded; i++) await wait(25);
  assert(!note.loaded);
  assert.notEqual(note.spaceDoc, temporary);
  const next = await ctx.outline.page(ws, id, { after: initial.nextAfter });
  assert.equal(next.items[0].text, 'Deep');
  assert.equal(next.items[0].version, initial.nextAfter.version);
});

test('a just-created note must be delivered and reauthorized before a cloud outline is returned', async t => {
  const s = await setup(t, { cloud: true });
  let delivered = false;
  let checks = 0;
  s.engine.waitForSynced = async (id, signal, options) => {
    signal.throwIfAborted();
    assert.equal(options.delivered, true);
    if (id === s.id) delivered = true;
  };
  s.server.catalog = ({ only }, scope) => {
    checks++;
    return { ...scope, ids: delivered ? only : [], hasMore: false };
  };
  assert.equal((await s.page()).items[0].text, 'آغاز');
  assert(delivered);
  assert(checks >= 2);
  s.server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
  await assert.rejects(s.page(), { code: 'permission_denied' });
});

test('cloud checks cover inactive notes, denials, account switches, missing access and Trash', async t => {
  const { server, host, ws, ctx, id, page, api, reveal } = await setup(t, {
    cloud: true,
  });
  const first = await page({ limit: 1 });
  assert.equal(first.items[0].text, 'آغاز');
  server.account$.next({ id: 'bob', label: 'Bob' });
  server.actor = 'bob';
  await assert.rejects(reveal(first.items[0]), { code: 'stale' });
  const next = await page();
  server.access.permissions.Workspace_Sync = false;
  await assert.rejects(page(), { code: 'permission_denied' });
  server.access.permissions.Workspace_Sync = true;
  const catalog = server.catalog;
  server.catalog = (_i, scope) => ({ ...scope, ids: [], hasMore: false });
  await assert.rejects(page(), { code: 'permission_denied' });
  await assert.rejects(reveal(next.items[0]), { code: 'permission_denied' });
  server.catalog = catalog;
  host.binding.access = {
    known: () => ({ read: 'denied', write: 'denied' }),
    refresh() {},
  };
  await assert.rejects(page(), { code: 'permission_denied' });
  host.binding.access = undefined;
  await ctx.docs.trash(ws, id);
  await assert.rejects(api.page(ws, id), { code: 'not_found' });
  const guest = await setup(t, { capabilities: [] });
  await assert.rejects(guest.page(), { code: 'missing_capability' });
  assert.throws(() => guest.watch(() => {}), { code: 'missing_capability' });
});

function viewer(t, s, items) {
  const channel = new EventTarget();
  const bounds = { top: 0, height: 500 };
  const blocks = new Map();
  const scrolled = [];
  const expanded = [];
  const view = {
    mode: 'page',
    host: {
      isConnected: true,
      store: { spaceDoc: s.doc, id: s.id },
      ownerDocument: {
        defaultView: channel,
        documentElement: { clientHeight: 1000 },
      },
      parentElement: { getBoundingClientRect: () => bounds },
      view: { getBlock: id => blocks.get(id) },
    },
    watchHost() {
      return { unsubscribe() {} };
    },
  };
  for (const [i, row] of items.entries()) {
    const block = {
      isConnected: true,
      top: 20 + i * 150,
      hidden: false,
      getBoundingClientRect: () => ({
        top: block.top,
        height: block.hidden ? 0 : 30,
        bottom: block.top + 30,
      }),
      scrollIntoView: () => scrolled.push(row.id),
      expandForNavigation: () => {
        expanded.push(row.id);
        for (const b of blocks.values()) b.hidden = false;
      },
    };
    blocks.set(row.id, block);
  }
  s.host.binding.view = () => view;
  s.host.binding.openDoc = (id, opts) => {
    assert.equal(id, s.id);
    assert.equal(opts.mode, 'page');
    s.activate();
  };
  const scroll = () => channel.dispatchEvent(new Event('scroll'));
  t.after(() => s.host.binding.set(s.workspace));
  return { view, scroll, blocks, scrolled, expanded };
}

async function until(test) {
  for (let i = 0; i < 130; i++) {
    if (test()) return;
    await wait(15);
  }
  assert.fail('listener did not receive expected state');
}
test('reveal opens the page, unfolds its ancestors only for this reader and scrolls the actual heading into view', async t => {
  const s = await setup(t);
  s.raw('Child').set('prop:collapsed', true);
  const { items } = await s.page();
  const { blocks, scrolled, expanded } = viewer(t, s, items);
  blocks.get(items[2].id).hidden = true;
  await s.reveal(items[2]);
  assert.deepEqual(scrolled, [items[2].id]);
  assert.deepEqual(expanded, [items[1].id]);
  assert.equal(s.raw('Child').get('prop:collapsed'), true);
  assert.deepEqual((await s.page()).items, items);
  assert.equal(s.host.binding.readOnly, true);
});

test('current follows visible, nonempty headings near the viewport center and clears on change of note', async t => {
  const s = await setup(t);
  const { items } = await s.page();
  const { scroll, blocks } = viewer(t, s, items);
  await assert.rejects(s.current(), { code: 'unavailable' });
  const seen = [];
  const sub = s.watch(value => seen.push(value));
  await until(() => seen.at(-1)?.status === 'inactive');
  s.activate();
  await until(() => seen.at(-1)?.heading?.id === items[1].id);
  assert.deepEqual(await s.current(), items[1]);
  blocks.get(items[1].id).hidden = true;
  for (let i = 0; i < 20; i++) scroll();
  await until(() => seen.at(-1)?.heading?.id === items[0].id);
  assert.equal(seen.length, 3);
  blocks.get(items[0].id).top = 500;
  scroll();
  await until(
    () => seen.at(-1)?.status === 'ready' && seen.at(-1)?.heading === null
  );
  s.host.binding.set(s.workspace);
  await until(() => seen.at(-1)?.status === 'inactive');
  sub.dispose();
  const total = seen.length;
  s.activate();
  scroll();
  await wait(200);
  assert.equal(seen.length, total);
});

test('remaining above the first heading does not poll the server while scrolling', async t => {
  const s = await setup(t, {
    cloud: true,
    blocks: [paragraph('Only normal text')],
  });
  const { scroll } = viewer(t, s, []);
  const seen = [];
  s.activate();
  const sub = s.watch(update => seen.push(update));
  await until(() => seen.at(-1)?.status === 'ready');
  assert.equal(seen.at(-1).heading, null);
  const checks = s.calls.length;
  for (let i = 0; i < 4; i++) {
    scroll();
    await wait(95);
  }
  assert.equal(s.calls.length, checks);
  sub.dispose();
});

test('titles are read incrementally and child reference limits apply across all lists', async t => {
  const s = await setup(t, {
    blocks: [heading(1, 'First'), heading(1, 'Next')],
  });
  const first = s.raw('First');
  const next = s.raw('Next');
  const initial = first.get('prop:text');
  const saved = initial.toString;
  initial.toString = () => {
    throw new Error('must not convert the entire heading');
  };
  try {
    assert.equal((await s.page()).items[0].text, 'First');
  } finally {
    initial.toString = saved;
  }
  const a = first.get('sys:children');
  const b = next.get('sys:children');
  const total = 100001;
  // Simulate malformed, detached child IDs without inserting 200k live blocks.
  Object.defineProperty(a, 'length', { value: total, configurable: true });
  Object.defineProperty(b, 'length', { value: total, configurable: true });
  const convert = b.toArray;
  b.toArray = () => {
    throw new Error('oversize child list was copied');
  };
  try {
    s.host.binding.invalidate(s.id, 'content');
    await assert.rejects(s.page(), { code: 'limit' });
  } finally {
    delete a.length;
    delete b.length;
    b.toArray = convert;
  }
});

test('grant loss during an outline read or subscription releases listeners and never delivers a pending label', async t => {
  const s = await setup(t, { cloud: true });
  const { items } = await s.page();
  const { scroll } = viewer(t, s, items);
  s.activate();
  const seen = [];
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  s.server.before = async () => {
    started.resolve();
    await release.promise;
  };
  const sub = s.watch(value => seen.push(value));
  const pending = s.page();
  await started.promise;
  await wait(50);
  s.host.grants.set(s.host.entries.get(plugin), [read], false);
  release.resolve();
  scroll();
  await assert.rejects(pending, { code: 'permission_denied' });
  await wait(200);
  assert.deepEqual(seen, []);
  sub.dispose();
});
