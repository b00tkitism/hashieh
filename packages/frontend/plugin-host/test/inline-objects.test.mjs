import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const original = 'متن 🌱 sample';
const read = 'notes.read',
  write = 'workspace.write',
  external = 'embeds.external';
const stale = { code: 'stale' },
  denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  missing = { code: 'not_found' };
const formula = latex => ({ kind: 'formula', latex });
const reference = (pageId, blockId) => ({
  kind: 'reference',
  pageId,
  ...(blockId && { blockId }),
});
const footnote = (label, reference) => ({ kind: 'footnote', label, reference });
const site = url => footnote('وب', { type: 'url', url });
const paragraph = text => ({ flavour: 'affine:paragraph', text });
async function setup(t, cloud = false) {
  const calls = [];
  const approve = { review: () => true };
  const files = new Map();
  const space = await collaboration(t, {
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: {
      capabilities: [read, write, external, 'members.read', 'storage'],
    },
    engine: {
      blob: {
        registerSource: async () => {},
        unregisterSource: async () => {},
        get: async k => files.get(k),
        set: async f => void files.set(f.key, f),
      },
    },
    review: async change => {
      calls.push(change);
      return approve.review(change);
    },
  });
  const { ctx, ws, workspace, server, host } = space;
  const target = await ctx.docs.create(ws, {
    title: 'Private note',
    blocks: [paragraph('Target')],
  });
  const id = await ctx.docs.create(ws, {
    title: 'Test',
    blocks: [paragraph(original), { flavour: 'affine:list', text: 'Task' }],
  });
  const visible = new Set([id, target]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => visible.has(k)).toSorted(),
    hasMore: false,
  });
  const doc = await ctx.docs.get(ws, id);
  const remote = await ctx.docs.get(ws, target);
  t.after(() => {
    doc.dispose();
    remote.dispose();
  });
  const find = (doc, flavour) =>
    doc.blocks().find(b => b.flavour === 'affine:' + flavour).id;
  const block = find(doc, 'paragraph'),
    list = find(doc, 'list'),
    link = find(remote, 'paragraph');
  const raw = workspace.docCollection.docs.get(id).spaceDoc.getMap('blocks');
  const text = raw.get(block).get('prop:text');
  const api = ctx.inline;
  const get = (key = block, opts) => api.get(ws, id, key, opts);
  const submit = method => (state, offset, object, opts) =>
    api[method](
      ws,
      id,
      { blockId: state.blockId, version: state.version, offset, object },
      opts
    );
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  return {
    ...space,
    approve,
    calls,
    id,
    target,
    doc,
    remote,
    block,
    list,
    link,
    raw,
    text,
    get,
    insert: submit('requestInsert'),
    update: submit('requestUpdate'),
    visible,
    grant,
  };
}

test('inline formulas use a single native character and keep both adjoining and in-place attributes', async t => {
  const { ctx, block, get, insert, update, text, calls } = await setup(t);
  assert(ctx.env.supports('inline-objects'));
  const style = { bold: true, future: { value: 8 } };
  text.format(0, text.length, style);
  const start = await get();
  assert.equal(start.text, original);
  assert.deepEqual(start.objects, []);
  await assert.rejects(insert(start, 5, formula('X')), invalid);
  assert.deepEqual(await insert(start, 6, formula('r^2')), {
    status: 'inserted',
    blockId: block,
    offset: 6,
  });
  assert.equal(calls[0].kind, 'inline-object');
  assert.equal(calls[0].after.latex, 'r^2');
  assert.deepEqual(calls[0].excerpt, { before: 'متن 🌱', after: ' sample' });
  assert.deepEqual(text.toDelta(), [
    { insert: 'متن 🌱', attributes: style },
    { insert: ' ', attributes: { latex: 'r^2' } },
    { insert: ' sample', attributes: style },
  ]);
  await assert.rejects(insert(start, 0, formula('X')), stale);
  text.format(6, 1, { italic: true, custom: { key: 42 } });
  const current = await get();
  assert.deepEqual(current.objects, [{ offset: 6, object: formula('r^2') }]);
  assert.deepEqual(await update(current, 6, formula('r^3')), {
    status: 'updated',
    blockId: block,
    offset: 6,
  });
  assert.equal(calls[1].before.latex, 'r^2');
  assert.deepEqual(text.toDelta()[1], {
    insert: ' ',
    attributes: { latex: 'r^3', italic: true, custom: { key: 42 } },
  });
  assert.equal((await get()).text, 'متن 🌱  sample');
  await assert.rejects(update(current, 6, formula('r^4')), stale);
  await assert.rejects(insert(await get(), 7, formula('r^3')), invalid);
});

test('note, block and same-page references resolve reachable targets and protect renamed or denied notes', async t => {
  const {
    get,
    insert,
    update,
    doc,
    text,
    link,
    target,
    visible,
    calls,
    approve,
    ctx,
    ws,
    id,
    list,
  } = await setup(t, true);
  const before = await get();
  const proposed = reference(target, link);
  await assert.rejects(
    insert(before, 0, reference(target, 'missing')),
    missing
  );
  assert.equal(calls.length, 0);
  approve.review = () => false;
  assert.deepEqual(await insert(before, 0, proposed), { status: 'cancelled' });
  assert.equal(text.toString(), original);
  approve.review = () => true;
  await insert(before, 0, proposed);
  assert.deepEqual(calls[1].after.target, { id: target, name: 'Private note' });
  assert.equal(calls[1].after.blockId, link);
  assert.deepEqual(text.toDelta()[0].attributes.reference, {
    type: 'LinkedPage',
    pageId: target,
    params: { blockIds: [link] },
  });
  const old = await get();
  assert.deepEqual(old.objects, [{ offset: 0, object: proposed }]);
  visible.delete(target);
  const deniedRead = await get();
  assert.deepEqual(deniedRead.objects, [
    { offset: 0, object: { kind: 'unavailable' } },
  ]);
  assert(!JSON.stringify(deniedRead).includes(target));
  await assert.rejects(update(old, 0, reference(id, list)), denied);
  visible.add(target);
  approve.review = async () => {
    await ctx.docs.updateMeta(ws, target, { title: 'New name' });
    return true;
  };
  await assert.rejects(update(old, 0, reference(id, list)), stale);
  assert.deepEqual((await get()).objects, old.objects);
  approve.review = () => {
    doc.transact(() => doc.setText(list, 'Changed elsewhere'));
    return true;
  };
  const next = { ...reference(id, list), title: 'اینجا', mode: 'page' };
  await update(old, 0, next);
  assert.equal(doc.block(list).text, 'Changed elsewhere');
  assert.deepEqual((await get()).objects, [{ offset: 0, object: next }]);
});

test('footnotes preserve their labels and validate attached files and website review independently', async t => {
  const { ctx, get, insert, update, list, target, calls, doc, block, grant } =
    await setup(t);
  const first = footnote('۱', { type: 'doc', docId: target });
  await insert(await get(list), 4, first);
  const old = await get(list);
  assert.deepEqual(old.objects, [{ offset: 4, object: first }]);
  const next = site('https://example.test/guide');
  grant(external, false);
  await assert.rejects(update(old, 4, next), denied);
  grant(external, true);
  await update(old, 4, next);
  assert.equal(calls.at(-1).after.url, next.reference.url);
  assert.deepEqual((await get(list)).objects, [{ offset: 4, object: next }]);
  const blobId = await ctx.storage.blobs.put(
    new Blob(['attachment'], { type: 'text/plain' })
  );
  const file = footnote('۲', { type: 'attachment', blobId });
  await assert.rejects(update(await get(list), 4, file), missing);
  doc.transact(() =>
    doc.insertBlock(doc.parent(block), {
      flavour: 'affine:attachment',
      props: { sourceId: blobId, name: 'README.txt' },
    })
  );
  await update(await get(list), 4, file);
  assert.equal(calls.at(-1).after.file.name, 'README.txt');
  assert.equal(
    doc.textRuns(list)[1].attributes.footnote.reference.fileName,
    'README.txt'
  );
  assert.deepEqual((await get(list)).objects, [{ offset: 4, object: file }]);
});

test('unknown content and member identifiers remain protected and cannot be written through inline editing', async t => {
  const { text, insert, update, get, calls, grant } = await setup(t);
  text.insert(0, ' ', { mention: { member: 'alice', notification: 'n1' } });
  text.insert(1, ' ', {
    reference: {
      type: 'LinkedPage',
      pageId: 'unknown',
      params: { commentId: 'c' },
    },
  });
  const start = await get();
  assert.deepEqual(start.objects, [
    {
      offset: 0,
      object: {
        kind: 'mention',
        mention: { member: 'alice', notification: 'n1' },
      },
    },
    { offset: 1, object: { kind: 'unavailable' } },
  ]);
  grant('members.read', false);
  assert.deepEqual((await get()).objects[0].object, { kind: 'unavailable' });
  await assert.rejects(update(start, 0, formula('x')), { code: 'unavailable' });
  await assert.rejects(update(start, 1, formula('x')), { code: 'unavailable' });
  for (const value of [
    formula(' '),
    formula('a'.repeat(10001)),
    { ...formula('x'), href: 'x' },
    reference('..'),
    site('javascript:alert(1)'),
    site('https://user@site.test/'),
    site('http://site.test'),
    footnote('', { type: 'doc', docId: 'x' }),
    footnote('1', {
      type: 'url',
      url: 'https://example.test',
      title: 'custom',
    }),
    { kind: 'mention', mention: { member: 'alice' } },
  ])
    await assert.rejects(insert(start, 0, value), invalid);
  assert.equal(calls.length, 0);
});

test('an unrelated character change invalidates only this paragraph, including an edit undone while reviewing', async t => {
  const {
    host,
    workspace,
    server,
    block,
    id,
    approve,
    get,
    insert,
    text,
    grant,
    calls,
  } = await setup(t, true);
  host.binding.set(workspace, id, true);
  const state = await get();
  await assert.rejects(insert(state, 0, formula('x')), { code: 'read_only' });
  host.binding.set(workspace, id, false);
  approve.review = () => {
    text.insert(0, '!');
    text.delete(0, 1);
    return true;
  };
  await assert.rejects(insert(state, 0, formula('x')), stale);
  assert.equal(text.toString(), original);
  const current = await get();
  grant(read, false);
  await assert.rejects(get(), denied);
  grant(read, true);
  await assert.rejects(insert(current, 0, formula('x')), stale);
  const cancel = new AbortController();
  approve.review = () => {
    cancel.abort();
    return true;
  };
  await assert.rejects(
    insert(await get(), 0, formula('x'), { signal: cancel.signal }),
    { name: 'AbortError' }
  );
  approve.review = () => {
    grant(write, false);
    return true;
  };
  await assert.rejects(insert(await get(), 0, formula('x')), denied);
  grant(write, true);
  const last = await get(block);
  approve.review = () => {
    server.account$.next({ id: 'bob' });
    server.account$.next({ id: 'alice' });
    return true;
  };
  await assert.rejects(insert(last, 0, formula('x')), { code: 'closed' });
  await assert.rejects(insert(last, 0, formula('x')), stale);
  assert.equal(calls.length, 4);
  assert.equal(text.toString(), original);
});

test('unavailable values are isolated copies and an inaccessible target has no comparison shortcut', async t => {
  const { target, text, get, insert, update, calls, visible } = await setup(
    t,
    true
  );
  text.insert(0, ' ', {
    reference: {
      type: 'LinkedPage',
      pageId: target,
      params: { commentId: 'comment' },
    },
  });
  const first = await get();
  Object.assign(first.objects[0].object, formula('tainted'));
  const check = await get();
  assert.deepEqual(check.objects, [
    { offset: 0, object: { kind: 'unavailable' } },
  ]);
  await assert.rejects(update(first, 0, formula('other')), {
    code: 'unavailable',
  });
  text.format(0, 1, { reference: { type: 'LinkedPage', pageId: target } });
  visible.delete(target);
  const hidden = await get();
  assert.deepEqual(hidden.objects, check.objects);
  for (const key of [target, 'unknown']) {
    await assert.rejects(update(hidden, 0, reference(key)), denied);
    await assert.rejects(insert(hidden, 0, reference(key)), denied);
    await assert.rejects(insert(hidden, 1, reference(key)), denied);
  }
  assert.equal(calls.length, 0);
});

test('URL footnotes retain native preview details on renaming alone and discard them on a new URL', async t => {
  const { text, get, update } = await setup(t);
  const url = 'https://example.test/a';
  const descriptor = {
    type: 'url',
    url,
    title: 'Native title',
    description: 'Original preview',
    favicon: 'https://example.test/icon',
  };
  text.insert(0, ' ', {
    footnote: { label: 'a', reference: descriptor },
    underline: true,
  });
  const state = await get();
  assert.deepEqual(
    state.objects[0].object,
    footnote('a', { type: 'url', url })
  );
  await update(state, 0, footnote('b', { type: 'url', url }));
  assert.deepEqual(text.toDelta()[0].attributes, {
    footnote: { label: 'b', reference: descriptor },
    underline: true,
  });
  const newer = site('https://example.test/b');
  await update(await get(), 0, newer);
  assert.deepEqual(text.toDelta()[0].attributes, {
    footnote: { label: newer.label, reference: newer.reference },
    underline: true,
  });
});

test('two footnotes with the same label and different targets keep both destinations in Markdown', async t => {
  const { ctx, ws, id, get, insert, target } = await setup(t);
  const a = footnote('1', { type: 'doc', docId: target });
  const b = site('https://example.test/guide');
  b.label = '1';
  await insert(await get(), 0, a);
  await insert(await get(), 3, b);
  const c = footnote('A [منبع] ۱ *ت*', { type: 'doc', docId: target });
  await insert(await get(), 5, c);
  const { data } = await ctx.docs.export(ws, id, { format: 'markdown' });
  const markdown = await data.text();
  // CommonMark can escape underscores in generated note IDs. The imported
  // objects below must still contain the exact (unescaped) IDs.
  assert(markdown.replaceAll('\\_', '_').includes(target));
  assert(
    decodeURIComponent(markdown).includes('https://example.test/guide'),
    markdown
  );
  const copy = await ctx.docs.import(ws, markdown, { format: 'markdown' });
  const rows = await ctx.docs.readBlocks(ws, copy.docId);
  const row = rows.find(x => x.text.includes('sample'));
  assert(row);
  const state = await ctx.inline.get(ws, copy.docId, row.id);
  assert.deepEqual(
    state.objects.map(x => x.object),
    [a, b, c]
  );
});

function format(space) {
  return (state, style, offset = 0, length = 3, opts) =>
    space.ctx.inline.format(
      space.ws,
      space.id,
      {
        blockId: state.blockId,
        version: state.version,
        style,
        offset,
        length,
      },
      opts
    );
}

test('rich styles decode real palette changes and retain native color, unknown marks, comments and links', async t => {
  const space = await setup(t);
  const { ctx, text, doc, get, list, block } = space;
  assert(ctx.env.supports('rich-formatting'));
  const change = format(space);
  const color = value =>
    'var(--affine-text-highlight-foreground-' + value + ')';
  const background = value => 'var(--affine-text-highlight-' + value + ')';
  const link = 'https://example.test/guide';
  const legacy = { other: { future: 2 }, 'comment-hidden': true };
  text.format(0, 3, {
    ...legacy,
    color: color('yellow'),
    background: background('purple'),
    bold: true,
    link,
  });
  text.format(1, 1, { other: { future: 3 } });
  const state = await get();
  assert.deepEqual(state.runs, [
    {
      offset: 0,
      length: 3,
      style: { bold: true, color: 'yellow', background: 'purple', link },
    },
    { offset: 3, length: original.length - 3, style: {} },
  ]);
  state.runs[0].style.color = 'blue';
  assert.equal((await get()).runs[0].style.color, 'yellow');
  const next = {
    color: 'teal',
    background: 'red',
    italic: true,
    strike: true,
    underline: true,
    code: true,
    bold: false,
  };
  assert.deepEqual(await change(state, next), {
    status: 'formatted',
    blockId: block,
    offset: 0,
    length: 3,
  });
  const data = text.toDelta();
  assert.equal(data[0].attributes.color, color('teal'));
  assert.equal(data[0].attributes.background, background('red'));
  assert.equal(data[0].attributes.link, link);
  assert.deepEqual(
    data.slice(0, 3).map(x => x.attributes.other),
    [{ future: 2 }, { future: 3 }, { future: 2 }]
  );
  assert(data.slice(0, 3).every(x => x.attributes['comment-hidden']));
  await assert.rejects(change(state, next), stale);
  const current = await get();
  const expected = {
    color: 'teal',
    background: 'red',
    italic: true,
    strike: true,
    underline: true,
    code: true,
    link,
  };
  assert.deepEqual(current.runs[0].style, expected);
  assert.equal(current.text, original);
  await change(await get(list), current.runs[0].style, 1, 2);
  assert.deepEqual((await get(list)).runs[1], {
    offset: 1,
    length: 2,
    style: expected,
  });
  await change(current, {
    background: null,
    link: null,
    color: undefined,
    code: false,
  });
  assert.deepEqual((await get()).runs[0].style, {
    color: 'teal',
    italic: true,
    strike: true,
    underline: true,
  });
  doc.transact(() =>
    doc.applyTextEdits([
      {
        id: block,
        start: 1,
        expected: 'ت',
        replacement: 'ب',
        inherit: 'replaced',
      },
    ])
  );
  assert.deepEqual(text.toDelta()[1].attributes.other, { future: 3 });
  assert.equal(text.toDelta()[1].attributes.color, color('teal'));
  await change(await get(), { color: null });
  assert.equal(text.toDelta()[1].attributes.color, undefined);
});

test('each native color round trips in both channels, arbitrary styles, URLs and object edits are rejected', async t => {
  const space = await setup(t);
  const { get, text, insert } = space;
  const change = format(space);
  for (const name of [
    'red',
    'orange',
    'yellow',
    'green',
    'teal',
    'blue',
    'purple',
    'grey',
  ]) {
    await change(await get(), { background: name, color: name }, 4, 2);
    assert.deepEqual((await get()).runs[1], {
      offset: 4,
      length: 2,
      style: { background: name, color: name },
    });
  }
  const old = await get();
  const before = text.toDelta();
  for (const style of [
    {},
    { color: undefined },
    { color: '#0af' },
    { background: 'var(--button)' },
    { color: 'RED' },
    { link: 'javascript:alert(1)' },
    { html: 'example' },
    { color: 'red', mention: { member: 'alice' } },
    { latex: 'x' },
    { color: 'blue', bold: null },
    { background: 'url(https://example.test/raw)' },
    { color: 'red', unknown: true },
  ])
    await assert.rejects(change(old, style), invalid);
  for (const [offset, length] of [
    [-1, 1],
    [0, 0],
    [4, 1],
    [5, 1],
    [1.5, 2],
    [8, 999],
  ]) {
    await assert.rejects(
      change(old, { color: 'green' }, offset, length),
      invalid
    );
  }
  assert.deepEqual(text.toDelta(), before);
  await insert(old, 3, formula('X'));
  const current = await get();
  await assert.rejects(change(current, { background: 'grey' }, 2, 2), invalid);
  await assert.rejects(change(current, { background: 'grey' }, 3, 1), invalid);
  await change(current, { color: 'purple' }, 0, 3);
  assert.deepEqual((await get()).objects, [
    { offset: 3, object: formula('X') },
  ]);
});

test('versions, revocation, offline and read-only checks cover rich edits and stale styles', async t => {
  const space = await setup(t, true);
  const { get, host, workspace, server, grant, text, id, visible } = space;
  const change = format(space);
  const state = await get();
  const style = { color: 'red' };
  host.binding.set(workspace, id, true);
  await assert.rejects(change(state, style), { code: 'read_only' });
  host.binding.set(workspace, id, false);
  visible.delete(id);
  await assert.rejects(change(state, style), denied);
  visible.add(id);
  const permission = host.binding.permission;
  host.binding.permission = async () => undefined;
  await assert.rejects(change(state, style), { code: 'offline' });
  host.binding.permission = permission;
  grant(write, false);
  await assert.rejects(change(state, style), denied);
  grant(write, true);
  const signal = AbortSignal.abort();
  await assert.rejects(change(state, style, 0, 2, { signal }), {
    name: 'AbortError',
  });
  server.before = () => {
    grant(read, false);
  };
  await assert.rejects(change(state, style), denied);
  server.before = undefined;
  grant(read, true);
  await assert.rejects(change(state, style), stale);
  const fresh = await get();
  text.format(0, 1, { underline: true });
  text.format(0, 1, { underline: null });
  await assert.rejects(change(fresh, style), stale);
  const current = await get();
  server.account$.next({ id: 'bob' });
  server.account$.next({ id: 'alice' });
  await assert.rejects(change(current, style), stale);
  assert.deepEqual(text.toDelta(), [{ insert: original }]);
});

test('unfamiliar native color and non-style marks stay on the original text', async t => {
  const space = await setup(t);
  const { get, text } = space;
  const older = {
    color: 'var(--legacy)',
    background: 'var(--new-value)',
    future: { revision: 1 },
  };
  text.format(0, 3, older);
  const state = await get();
  assert.deepEqual(state.runs, [
    { offset: 0, length: original.length, style: {} },
  ]);
  await format(space)(state, { bold: true });
  assert.deepEqual(text.toDelta()[0].attributes, { ...older, bold: true });
});

test('mobile keyboard palette values decode like the desktop colors and survive unrelated edits and native snapshot import', async t => {
  const space = await setup(t);
  const { ctx, ws, id, text, get } = space;
  const mobile = {
    color: 'var(--affine-v2-text-highlight-fg-purple)',
    background: 'var(--affine-v2-text-highlight-bg-orange)',
  };
  text.format(0, 3, mobile);
  const before = await get();
  assert.deepEqual(before.runs[0].style, {
    color: 'purple',
    background: 'orange',
  });
  await format(space)(before, { underline: true });
  assert.deepEqual(text.toDelta()[0].attributes, {
    ...mobile,
    underline: true,
  });
  const snapshot = { format: 'snapshot' };
  const { data } = await ctx.docs.export(ws, id, snapshot);
  const other = await ctx.docs.import(ws, await data.text(), snapshot);
  const blocks = await ctx.docs.readBlocks(ws, other.docId);
  const part = blocks.find(b => b.text === original);
  assert(part);
  const copy = await ctx.inline.get(ws, other.docId, part.id);
  assert.deepEqual(copy.runs, (await get()).runs);
});

test('an edit that would make a paragraph too complex to read does not apply', async t => {
  const space = await setup(t);
  const { text, get } = space;
  text.delete(0, text.length);
  text.applyDelta(
    Array.from({ length: 4096 }, (_, i) => ({
      insert: i === 0 ? 'abc' : 'x',
      attributes: i % 2 ? { bold: true } : { italic: true },
    }))
  );
  const state = await get();
  assert.equal(state.runs.length, 4096);
  await assert.rejects(format(space)(state, { color: 'red' }, 1, 1), {
    code: 'limit',
  });
  const after = await get();
  assert.deepEqual(after.runs, state.runs);
  assert.equal(after.text, state.text);
});
