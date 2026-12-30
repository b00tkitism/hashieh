import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const unavailable = { code: 'unavailable' };
const limit = { code: 'limit' };
const { Text } = app.modules['@blocksuite/affine/store'];
// happy-dom's sanitizer discards this native data attribute. Exercise the
// native wire codec here and the complete HTML paste handler in the browser.
const { decompressFromEncodedURIComponent } = createRequire(
  new URL('../../../../blocksuite/framework/std/package.json', import.meta.url)
)('lz-string');

function platform(t) {
  const calls = [];
  const delivered = [];
  const control = {};
  const old = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const item = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    value: class {
      constructor(data) {
        if (control.refuse)
          throw new DOMException('Refused', 'NotAllowedError');
        this.data = data;
      }
    },
  });
  const clipboard = {
    async write([{ data }]) {
      calls.push(data);
      const values = await Promise.all(
        Object.entries(data).map(async ([name, pending]) => {
          const blob = await pending;
          assert.equal(blob.type, name);
          return [name, await blob.text()];
        })
      );
      await control.hold?.();
      delivered.push(Object.fromEntries(values));
    },
  };
  Object.defineProperty(navigator, 'clipboard', {
    value: clipboard,
    configurable: true,
  });
  t.after(() => {
    if (old) Object.defineProperty(navigator, 'clipboard', old);
    else delete navigator.clipboard;
    if (item) Object.defineProperty(globalThis, 'ClipboardItem', item);
    else delete globalThis.ClipboardItem;
  });
  return { calls, delivered, control, clipboard };
}

async function setup(t, cloud = false) {
  const os = platform(t);
  const files = new Map();
  const reviews = [];
  const checks = [];
  const controls = { approve: () => true, copy: () => true };
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      capabilities: [
        'notes.read',
        'workspace.write',
        'storage',
        'editor.observe',
        'clipboard.copy',
      ],
    },
    review: async review => {
      reviews.push(review);
      return controls.approve(review);
    },
    engine: {
      blob: {
        registerSource: async () => {},
        unregisterSource: async () => {},
        get: async key => files.get(key),
        set: async file => void files.set(file.key, file),
      },
    },
  });
  const { ctx, ws, workspace, server, host } = page;
  const { binding } = host;
  const target = await ctx.docs.create(ws, { title: 'Destination' });
  const id = await ctx.docs.create(ws, {
    title: 'Source',
    blocks: [
      { flavour: 'affine:paragraph', text: 'prefix سلام suffix' },
      { flavour: 'affine:paragraph', text: 'second' },
    ],
  });
  const visible = new Set([id, target]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => visible.has(id)).toSorted(),
  });
  const document = workspace.docCollection.docs.get(id);
  const store = document.getStore({ id }).load();
  const body = document.spaceDoc;
  const editor = {
    isConnected: true,
    store,
    std: { store, range: { binding: { isComposing: false } } },
    view: {
      getBlock: key =>
        store.getBlock(key) && {
          isConnected: true,
          host: editor,
          viewType: 'display',
          closest: selector =>
            selector === 'editor-host' ? editor : { closest: () => editor },
        },
    },
  };
  binding.set(workspace, id);
  binding.editor = doc => (doc === body ? { store, Text } : undefined);
  host.input.current = () => editor;
  binding.permission = async (space, action, key, mode) => {
    if (action !== 'Doc_Copy') return true;
    checks.push({ workspace: space.id, action, key, mode });
    return controls.copy();
  };
  t.after(binding.attach(body, store.history.undoManager));
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const note = doc.blocks().find(block => block.flavour === 'affine:note').id;
  const [first, second] = doc.block(note).children;
  const raw = key => body.getMap('blocks').get(key);
  const text = key => raw(key).get('prop:text');
  function select(key, offset = -1, length = 0) {
    return {
      kind: offset < 0 ? 'block' : 'text',
      id: key,
      workspace: ws.id,
      doc: id,
      offset,
      length,
      selected:
        offset < 0
          ? ''
          : text(key)
              .toString()
              .slice(offset, offset + length),
      revision: app.blockRevision(body.getMap('blocks'), key),
      flavour: raw(key).get('sys:flavour'),
      writable: true,
    };
  }
  async function file(content = 'فایل', type = 'text/plain', image = false) {
    const key = await ctx.storage.blobs.put(new Blob([content], { type }));
    let block;
    doc.transact(() => {
      block = doc.insertBlock(
        note,
        image
          ? {
              flavour: 'affine:image',
              props: { sourceId: key, caption: 'Picture' },
            }
          : {
              flavour: 'affine:attachment',
              props: { sourceId: key, name: 'آزمون.txt' },
            }
      );
    });
    return { key, block };
  }
  const parse = async () => {
    const payload = os.delivered.at(-1);
    const match = payload['text/html'].match(
      /^<div data-blocksuite-snapshot="([^"]+)">/
    );
    assert.ok(match);
    const items = JSON.parse(decompressFromEncodedURIComponent(match[1]));
    const job = store.getTransformer();
    const adapter = new app.ClipboardAdapter(job, store.provider);
    const snapshot = await adapter.toSliceSnapshot({
      file: items[app.ClipboardAdapter.MIME],
      assets: job.assetsManager,
    });
    assert.equal(snapshot.type, 'slice');
    assert.equal(snapshot.workspaceId, ws.id);
    assert.equal(snapshot.pageId, id);
    assert.equal(snapshot.content[0].flavour, 'affine:note');
    return {
      blocks: snapshot.content[0].children,
      assets: job.assetsManager.getAssets(),
      snapshot,
      job,
      payload,
    };
  };
  return {
    ...page,
    editor,
    binding,
    doc,
    id,
    note,
    store,
    body,
    first,
    second,
    raw,
    text,
    target,
    visible,
    controls,
    checks,
    reviews,
    files,
    os,
    file,
    parse,
    select: (...ranges) => {
      const current = ranges.map(args => select(...args));
      host.actions.read = () => current;
    },
    grant: (cap, value) =>
      host.grants.set(host.entries.get(plugin), [cap], value),
    copy: (ids = [first], opts) =>
      ctx.clipboard.requestCopyBlocks(ws, id, ids, opts),
    live: opts => ctx.clipboard.requestCopySelection(ws, id, opts),
  };
}

test('the native decoder restores a selected tree, marks, references and the exact binary assets', async t => {
  const {
    first,
    second,
    text,
    raw,
    target,
    store,
    copy,
    file,
    parse,
    reviews,
    workspace,
  } = await setup(t);
  const child = store.addBlock(
    'affine:list',
    { type: 'todo', checked: true, text: new Text('Child') },
    first
  );
  text(first).format(7, 4, { bold: true });
  text(first).insert(11, ' ', {
    reference: {
      type: 'LinkedPage',
      pageId: target,
      params: { blockIds: [second], mode: 'page' },
      title: 'Visit',
    },
  });
  raw(first).set('prop:meta:createdBy', 'sensitive');
  const attachment = await file();
  const image = await file(
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    'image/png',
    true
  );
  assert.equal(await copy([first, attachment.block, image.block]), 'copied');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].kind, 'copy-selection');
  assert.deepEqual(reviews[0].ids, [
    first,
    child,
    attachment.block,
    image.block,
  ]);
  assert.deepEqual(reviews[0].references, [
    { id: target, name: 'Destination', blockIds: [second] },
  ]);
  assert.equal(reviews[0].files.length, 2);
  assert.equal(reviews[0].files[0].name, 'آزمون.txt');
  const { blocks, assets, payload, snapshot, job } = await parse();
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].children[0].props.checked, true);
  assert.equal(blocks[0].children[0].props.type, 'todo');
  assert.equal(blocks[0].props.text.delta[1].attributes.bold, true);
  assert.deepEqual(blocks[0].props.text.delta[2].attributes.reference.params, {
    blockIds: [second],
    mode: 'page',
  });
  assert.equal(blocks[1].props.sourceId, attachment.key);
  assert.equal(blocks[2].props.sourceId, image.key);
  assert.equal(await assets.get(attachment.key).text(), 'فایل');
  assert.deepEqual(
    Array.from(new Uint8Array(await assets.get(image.key).arrayBuffer())),
    [137, 80, 78, 71, 13, 10, 26, 10]
  );
  assert.equal(assets.size, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /sensitive/);
  assert.match(payload['text/plain'], /سلامVisit/);
  assert.match(payload['text/html'], /<strong>سلام<\/strong>/);
  // Like native paste, unwrap the note before mounting into the destination.
  const destination = workspace.docCollection.docs
    .get(target)
    .getStore({ id: target })
    .load();
  const parent = destination.root.children.find(
    block => block.flavour === 'affine:note'
  ).id;
  const slice = await job.snapshotToSlice(
    { ...snapshot, content: blocks.slice(0, 1) },
    destination,
    parent
  );
  assert.equal(slice.content[0].children[0].props.checked, true);
  assert.equal(
    slice.content[0].props.text.yText.toDelta()[2].attributes.reference.pageId,
    target
  );
});

test('a live rich range copies exactly the text and typed marks, no records, hidden children or comment IDs', async t => {
  const { first, live, select, store, text, body, raw, parse, reviews } =
    await setup(t);
  store.addBlock('affine:paragraph', { text: new Text('Secret child') }, first);
  text(first).format(7, 4, {
    italic: true,
    'comment-hidden': 'Private',
    extra: 'Private',
  });
  body.getMap('ext:' + plugin + ':' + first).set('private', 'Record');
  raw(first).set('prop:comments', { mine: true });
  select([first, 7, 4]);
  assert.equal(await live(), 'copied');
  const { blocks, payload, snapshot } = await parse();
  assert.deepEqual(blocks[0].children, []);
  assert.deepEqual(blocks[0].props.text.delta, [
    { insert: 'سلام', attributes: { italic: true } },
  ]);
  assert.equal(payload['text/plain'], 'سلام');
  assert.match(payload['text/html'], /<em>سلام<\/em>/);
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /Record|Secret|Private|prefix|suffix|comments/
  );
  assert.equal(reviews[0].excerpt, 'سلام');
});

test('multiple line ranges clip at both ends, escape HTML, and preserve native formulas', async t => {
  const { first, second, text, live, select, parse } = await setup(t);
  text(first).insert(text(first).length, '<img onerror=bad>');
  text(second).insert(1, ' ', { latex: 'x^2' });
  select([first, 18, 17], [second, 0, 3]);
  assert.equal(await live(), 'copied');
  const { blocks, payload } = await parse();
  assert.deepEqual(blocks[1].props.text.delta[1], {
    insert: ' ',
    attributes: { latex: 'x^2' },
  });
  assert.equal(payload['text/plain'], '<img onerror=bad>\nsx^2e');
  assert.match(payload['text/html'], /&lt;img onerror=bad&gt;/);
  assert.doesNotMatch(payload['text/html'], /<img/);
});
test('block selection includes every descendant once and works with a read-only page', async t => {
  const { first, select, live, store, parse, grant } = await setup(t);
  const child = store.addBlock(
    'affine:paragraph',
    { text: new Text('Child') },
    first
  );
  grant('workspace.write', false);
  select([first], [child]);
  assert.equal(await live(), 'copied');
  const { blocks } = await parse();
  assert.equal(blocks.length, 1);
  assert.deepEqual(
    blocks[0].children.map(row => row.id),
    [child]
  );
});

test('native transfer is separate from direct clipboard API and requires a host decision each time', async t => {
  const { copy, os, controls, reviews, ctx } = await setup(t);
  controls.approve = () => false;
  assert.equal(await copy(), 'cancelled');
  assert.equal(os.calls.length, 0);
  controls.approve = () => true;
  os.control.refuse = true;
  await assert.rejects(copy(), denied);
  assert.equal(os.delivered.length, 0);
  os.control.refuse = false;
  assert.equal(await copy(), 'copied');
  assert.equal(reviews.length, 3);
  assert.equal(os.delivered.length, 1);
  assert.equal(typeof ctx.clipboard.readText, 'function');
  assert.equal(typeof ctx.clipboard.writeText, 'function');
  assert.equal(typeof ctx.clipboard.read, 'function');
  assert.equal(typeof ctx.clipboard.write, 'function');
});

test('a changing source, a lost editor and a moved range cannot redirect approval', async t => {
  const { copy, text, first, controls, os, select, live, editor, reviews } =
    await setup(t);
  controls.approve = () => {
    text(first).insert(0, 'x');
    text(first).delete(0, 1);
    return true;
  };
  await assert.rejects(copy(), stale);
  select([first, 7, 4]);
  const pending = live();
  select([first, 0, 6]);
  await assert.rejects(pending, stale);
  assert.equal(reviews.length, 1);
  controls.approve = () => {
    editor.isConnected = false;
    return true;
  };
  await assert.rejects(live(), stale);
  assert.deepEqual(os.delivered, []);
});

test('revocation followed by a regrant, an aborted caller and a workspace switch end a review', async t => {
  const { copy, grant, binding, workspace, controls, os, id } = await setup(t);
  controls.approve = () => {
    grant('clipboard.copy', false);
    grant('clipboard.copy', true);
    return true;
  };
  await assert.rejects(copy());
  const controller = new AbortController();
  controls.approve = () => {
    controller.abort();
    return true;
  };
  await assert.rejects(copy(undefined, { signal: controller.signal }), {
    name: 'AbortError',
  });
  controls.approve = () => {
    binding.set(undefined);
    binding.set(workspace, id);
    return true;
  };
  await assert.rejects(copy());
  assert.deepEqual(os.delivered, []);
});

test('cloud checks Doc_Copy both before review and before releasing either reserved MIME type', async t => {
  const { copy, controls, checks, id, ws, os, reviews } = await setup(t, true);
  controls.copy = () => false;
  await assert.rejects(copy(), denied);
  assert.equal(reviews.length, 0);
  controls.copy = () => !reviews.length;
  await assert.rejects(copy(), denied);
  assert.equal(os.calls.length, 1);
  await Promise.all(
    Object.values(os.calls[0]).map(value => assert.rejects(value))
  );
  assert.equal(os.delivered.length, 0);
  controls.copy = () => true;
  assert.equal(await copy(), 'copied');
  assert.equal(checks.length, 5);
  for (const call of checks)
    assert.deepEqual(call, {
      workspace: ws.id,
      action: 'Doc_Copy',
      key: id,
      mode: 'fresh',
    });
});

test('cloud visibility must cover each reference before and after the decision', async t => {
  const { first, text, target, visible, reviews, controls, copy, os } =
    await setup(t, true);
  text(first).insert(0, ' ', {
    reference: { type: 'LinkedPage', pageId: target },
  });
  visible.delete(target);
  await assert.rejects(copy(), denied);
  assert.equal(reviews.length, 0);
  visible.add(target);
  controls.approve = () => {
    visible.delete(target);
    return true;
  };
  await assert.rejects(copy(), denied);
  assert.equal(reviews.length, 1);
  assert.deepEqual(os.delivered, []);
});

test('a successful copy refresh is allowed but an access change during authorization invalidates both formats', async t => {
  const { copy, binding, controls, os } = await setup(t, true);
  let permission = 'allowed';
  binding.access = {
    known: () => ({ read: 'allowed', write: 'allowed' }),
    copy: () => permission,
    refresh: () => {},
    watch: () => () => {},
  };
  controls.copy = () => {
    binding.accessChanged.emit();
    return true;
  };
  assert.equal(await copy(), 'copied');
  let authorized = false;
  controls.approve = () => {
    authorized = true;
    return true;
  };
  controls.copy = () => {
    if (authorized) {
      permission = 'unknown';
      binding.accessChanged.emit();
      permission = 'allowed';
    }
    return true;
  };
  await assert.rejects(copy(), denied);
  assert.equal(os.delivered.length, 1);
});

test('no file bytes are read without storage and missing, oversize or corrupted files abort the entire transfer', async t => {
  const { file, files, grant, copy, first, os, reviews, workspace } =
    await setup(t);
  const source = await file();
  const previous = files.get(source.key);
  let readCount = 0;
  workspace.engine.blob.get = async key => {
    readCount++;
    return files.get(key);
  };
  const submit = () => copy([first, source.block]);
  grant('storage', false);
  await assert.rejects(submit(), denied);
  assert.equal(readCount, 0);
  assert.equal(await copy(), 'copied');
  grant('storage', true);
  files.delete(source.key);
  await assert.rejects(submit(), { code: 'not_downloaded' });
  files.set(source.key, {
    ...previous,
    data: new Uint8Array(previous.data.byteLength),
  });
  await assert.rejects(submit(), unavailable);
  files.set(source.key, { ...previous, data: new Uint8Array(1024 * 1024 + 1) });
  await assert.rejects(submit(), limit);
  assert.equal(reviews.length, 1);
  assert.equal(os.delivered.length, 1);
});

test('a file grant revoked during review cannot be revived by granting it again', async t => {
  const { file, copy, grant, controls, os } = await setup(t);
  const source = await file();
  controls.approve = () => {
    grant('storage', false);
    grant('storage', true);
    return true;
  };
  await assert.rejects(copy([source.block]));
  assert.equal(os.delivered.length, 0);
});

test('an attachment footnote must travel with its file, a mention cannot be copied', async t => {
  const { first, text, file, copy, reviews, parse } = await setup(t);
  const source = await file();
  text(first).insert(0, ' ', {
    footnote: {
      label: '1',
      reference: { type: 'attachment', blobId: source.key },
    },
  });
  await assert.rejects(copy(), unavailable);
  assert.equal(await copy([first, source.block]), 'copied');
  const { blocks } = await parse();
  assert.deepEqual(
    blocks[0].props.text.delta[0].attributes.footnote.reference,
    {
      type: 'attachment',
      blobId: source.key,
      fileName: 'آزمون.txt',
      fileType: 'text/plain',
    }
  );
  text(first).insert(1, ' ', { mention: { member: 'alice' } });
  await assert.rejects(copy([first, source.block]), unavailable);
  assert.equal(reviews.length, 1);
});

test('invalid roots, ambiguous parents, empty ranges, split characters and active composition never request consent', async t => {
  const {
    first,
    second,
    raw,
    text,
    editor,
    copy,
    select,
    live,
    reviews,
    store,
  } = await setup(t);
  await assert.rejects(copy([]), invalid);
  await assert.rejects(copy([first, first]), invalid);
  const child = store.addBlock(
    'affine:paragraph',
    { text: new Text('Nested') },
    first
  );
  await assert.rejects(copy([first, child]), invalid);
  select([first, 0, 0]);
  await assert.rejects(live(), invalid);
  text(first).insert(0, '🌳');
  select([first, 1, 1]);
  await assert.rejects(live(), invalid);
  editor.std.range.binding.isComposing = true;
  await assert.rejects(live(), { code: 'busy' });
  raw(second).get('sys:children').push([child]);
  await assert.rejects(copy(), unavailable);
  assert.equal(reviews.length, 0);
});

test('host limits cannot fall back to a partial clipboard', async t => {
  const { copy, first, text, os, reviews } = await setup(t);
  await assert.rejects(
    copy(Array.from({ length: 65 }, (_, i) => String(i))),
    limit
  );
  text(first).insert(0, 'x'.repeat(65537));
  await assert.rejects(copy(), limit);
  assert.equal(reviews.length, 0);
  assert.equal(os.calls.length, 0);
});
function replaceProperty(t, object, key, value) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { configurable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(object, key, descriptor);
    else delete object[key];
  });
}

test('copy is refused with no rich clipboard or no large-transfer worker and never writes a plain fallback', async t => {
  const { first, text, copy, os, reviews } = await setup(t);
  replaceProperty(t, globalThis, 'Worker', undefined);
  text(first).insert(0, 'n'.repeat(35000));
  await assert.rejects(copy(), unavailable);
  assert.equal(reviews.length, 1);
  os.clipboard.write = undefined;
  await assert.rejects(copy(), unavailable);
  assert.equal(reviews.length, 1);
  assert.deepEqual(os.delivered, []);
});

test('revocation while compressing terminates the worker and rejects both pending MIME representations', async t => {
  const { first, text, copy, os, grant } = await setup(t);
  text(first).insert(0, 'n'.repeat(35000));
  const jobs = [];
  let ended = 0;
  replaceProperty(t, globalThis, 'environment', { subPath: '/app/' });
  replaceProperty(
    t,
    globalThis,
    'Worker',
    class {
      constructor(url) {
        this.url = url;
      }
      postMessage(data) {
        jobs.push({ url: this.url, length: data.length });
        queueMicrotask(() => grant('clipboard.copy', false));
      }
      terminate() {
        ended++;
      }
    }
  );
  await assert.rejects(copy());
  await new Promise(setImmediate);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].url, /^\/app\/js\/clipboard-snapshot-.+\.worker\.js/);
  assert(jobs[0].length > 32768);
  assert.equal(ended, 1);
  assert.equal(os.calls.length, 1);
  await Promise.all(
    Object.values(os.calls[0]).map(value => assert.rejects(value))
  );
  assert.equal(os.delivered.length, 0);
});

test('offline or indeterminate cloud rights and a switch back to the original account do not authorize a copy', async t => {
  const { copy, server, controls, os, reviews } = await setup(t, true);
  controls.copy = () => undefined;
  await assert.rejects(copy(), { code: 'offline' });
  assert.equal(reviews.length, 0);
  controls.copy = () => true;
  controls.approve = () => {
    server.account$.next({ id: 'bob' });
    server.account$.next({ id: 'alice' });
    return true;
  };
  await assert.rejects(copy());
  assert.equal(reviews.length, 1);
  assert.equal(os.delivered.length, 0);
});

test('taking away editor.observe prevents a live range but permits a separately approved explicit block', async t => {
  const { first, select, copy, live, grant, reviews } = await setup(t);
  select([first, 7, 4]);
  grant('editor.observe', false);
  await assert.rejects(live(), denied);
  assert.equal(await copy(), 'copied');
  assert.equal(reviews.length, 1);
  grant('notes.read', false);
  await assert.rejects(copy(), denied);
  assert.equal(reviews.length, 1);
});

test('a late source invalidation behind a previous slow clipboard write cannot publish the approved item', async t => {
  const { ctx, copy, controls, os, binding, id } = await setup(t, true);
  const started = Promise.withResolvers();
  const previous = Promise.withResolvers();
  const ready = Promise.withResolvers();
  os.control.hold = async () => {
    started.resolve();
    await previous.promise;
  };
  const old = ctx.clipboard
    .write({ text: 'Previous', html: '<p>Previous</p>' })
    .catch(() => undefined);
  await started.promise;
  controls.approve = () => {
    setImmediate(ready.resolve);
    return true;
  };
  const current = copy();
  await Promise.race([ready.promise, current]);
  binding.invalidate(id, 'access');
  previous.resolve();
  await assert.rejects(current, denied);
  await old;
  await new Promise(setImmediate);
  assert.equal(os.delivered.length, 1);
  assert.equal(os.delivered[0]['text/plain'], 'Previous');
});
test('review discloses every distinct link target and excludes cached website metadata', async t => {
  const { first, text, copy, reviews, parse } = await setup(t);
  const a = 'https://example.test/one?a=1&b=2';
  const b = 'https://example.test/two';
  text(first).format(0, 3, { link: a });
  text(first).format(7, 4, { link: a, bold: true });
  text(first).insert(6, ' ', {
    footnote: {
      label: 'site',
      reference: { type: 'url', url: b, title: 'Hidden website cache' },
    },
  });
  assert.equal(await copy(), 'copied');
  assert.deepEqual(reviews[0].links, [a, b]);
  const { snapshot, payload } = await parse();
  assert.doesNotMatch(JSON.stringify(snapshot), /Hidden website cache/);
  assert.match(
    payload['text/html'],
    /href="https:\/\/example.test\/one\?a=1&amp;b=2"/
  );
  text(first).format(0, 3, { link: 'https://user:password@example.test/' });
  await assert.rejects(copy(), unavailable);
  assert.equal(reviews.length, 1);
});

test('clipboard file loading errors keep native error details private', async t => {
  const { copy, file, workspace, os, reviews } = await setup(t);
  const { block } = await file();
  workspace.engine.blob.get = async () => {
    throw new Error('private storage worker response');
  };
  await assert.rejects(copy([block]), error => {
    assert.equal(error.code, 'unavailable');
    assert.doesNotMatch(error.message, /private storage/);
    return true;
  });
  assert.equal(reviews.length, 0);
  assert.equal(os.delivered.length, 0);
});
test('closed reference visibility is checked after queue settlement, with or without a grant notice', async t => {
  for (const withNotice of [false, true])
    await t.test(withNotice ? 'live notice' : 'fresh visibility', async t => {
      const {
        ctx,
        copy,
        first,
        text,
        target,
        visible,
        topic,
        checks,
        controls,
        os,
      } = await setup(t, true);
      text(first).insert(0, ' ', {
        reference: { type: 'LinkedPage', pageId: target },
      });
      const started = Promise.withResolvers();
      const previous = Promise.withResolvers();
      const ready = Promise.withResolvers();
      os.control.hold = async () => {
        started.resolve();
        await previous.promise;
      };
      const old = ctx.clipboard
        .write({ text: 'Previous', html: '<p>Previous</p>' })
        .catch(() => undefined);
      await started.promise;
      controls.approve = () => {
        setImmediate(ready.resolve);
        return true;
      };
      const current = copy();
      await Promise.race([ready.promise, current]);
      assert(topic('doc.grants.changed').observed);
      assert.equal(checks.length, 2);
      visible.delete(target);
      if (withNotice) topic('doc.grants.changed').next({ docId: target });
      previous.resolve();
      await assert.rejects(current, denied);
      await old;
      await new Promise(setImmediate);
      assert.equal(os.delivered.length, 1);
      assert.equal(os.delivered[0]['text/plain'], 'Previous');
      assert.equal(topic('doc.grants.changed').observed, false);
      if (!withNotice) assert.equal(checks.length, 3);
    });
});

test('a closed reference removed while loading an attachment never reaches the review', async t => {
  for (const withNotice of [false, true])
    await t.test(withNotice ? 'live notice' : 'fresh visibility', async t => {
      const {
        copy,
        first,
        text,
        target,
        visible,
        topic,
        reviews,
        file,
        os,
        workspace,
        files,
      } = await setup(t, true);
      const attachment = await file();
      text(first).insert(0, ' ', {
        reference: { type: 'LinkedPage', pageId: target },
      });
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      workspace.engine.blob.get = async key => {
        started.resolve();
        await release.promise;
        return files.get(key);
      };
      const current = copy([first, attachment.block]);
      await Promise.race([started.promise, current]);
      assert(topic('doc.grants.changed').observed);
      visible.delete(target);
      if (withNotice) topic('doc.grants.changed').next({ docId: target });
      release.resolve();
      await assert.rejects(current, denied);
      assert.deepEqual(reviews, []);
      assert.deepEqual(os.calls, []);
      assert.equal(topic('doc.grants.changed').observed, false);
    });
});
test('a size-less image can be refused from current verified metadata without reading the full blob', async t => {
  const { file, raw, copy, workspace, reviews } = await setup(t);
  const image = await file(new Uint8Array(1024 * 1024 + 1), 'image/png', true);
  raw(image.block).set('prop:size', -1);
  let reads = 0;
  workspace.engine.blob.get = async () => {
    reads++;
    return undefined;
  };
  await assert.rejects(copy([image.block]), limit);
  assert.equal(reads, 0);
  assert.equal(reviews.length, 0);
});

test('unrelated workspace uploads refresh the review without cancelling it or accepting an older answer', async t => {
  const { first, text, target, controls, checks, copy, os, topic } =
    await setup(t, true);
  text(first).insert(0, ' ', {
    reference: { type: 'LinkedPage', pageId: target },
  });
  const uploads = topic('workspace.access.changed');
  const notify = () =>
    uploads.next({ changed: true, reason: 'quota-state-changed' });
  const started = Promise.withResolvers();
  const decision = Promise.withResolvers();
  controls.approve = () => {
    started.resolve();
    return decision.promise;
  };
  const pending = copy();
  await Promise.race([started.promise, pending]);
  const count = checks.length;
  assert.equal(uploads.observers.length, 1);
  controls.copy = () => {
    if (checks.length === count + 1) notify();
    return true;
  };
  notify();
  notify();
  await new Promise(setImmediate);
  assert.equal(checks.length, count + 2);
  assert.deepEqual(os.calls, []);
  decision.resolve(true);
  assert.equal(await pending, 'copied');
  assert.equal(checks.length, count + 3);
  assert.equal(os.delivered.length, 1);
  assert.equal(uploads.observed, false);
});

test('a broad notice that removes a referenced note closes the open review before approval', async t => {
  const { first, text, target, visible, controls, copy, os, topic } =
    await setup(t, true);
  text(first).insert(0, ' ', {
    reference: { type: 'LinkedPage', pageId: target },
  });
  const started = Promise.withResolvers();
  const decision = Promise.withResolvers();
  controls.approve = () => {
    started.resolve();
    return decision.promise;
  };
  const pending = copy();
  await Promise.race([started.promise, pending]);
  visible.delete(target);
  topic('workspace.members.changed').next({ changed: true });
  await assert.rejects(pending, denied);
  decision.resolve(true);
  assert.equal(topic('workspace.members.changed').observed, false);
  assert.deepEqual(os.calls, []);
});

test('a workspace notice during every check is bounded and never releases clipboard data', async t => {
  const { controls, checks, copy, os, topic } = await setup(t, true);
  controls.approve = () => {
    controls.copy = () => {
      topic('workspace.config.changed').next({ changed: true });
      return true;
    };
    return true;
  };
  await assert.rejects(copy(), { code: 'busy' });
  assert.equal(checks.length, 5);
  assert.deepEqual(os.delivered, []);
  assert.equal(topic('workspace.config.changed').observed, false);
});

test('native ready events for all five subscriptions never masquerade as revoked grants', async t => {
  const { first, text, target, controls, copy, os, topic, checks } =
    await setup(t, true);
  text(first).insert(0, ' ', {
    reference: { type: 'LinkedPage', pageId: target },
  });
  controls.approve = () => {
    for (const name of [
      'doc.grants.changed',
      'doc.share-state.changed',
      'workspace.members.changed',
      'workspace.access.changed',
      'workspace.config.changed',
    ])
      topic(name).next({ type: 'ready' });
    return true;
  };
  assert.equal(await copy(), 'copied');
  assert.equal(checks.length, 3);
  assert.equal(os.delivered.length, 1);
});

test('cancelling the review aborts a background visibility refresh already waiting on the cloud', async t => {
  const { copy, controls, server, calls, topic, os } = await setup(t, true);
  const started = Promise.withResolvers();
  const hold = Promise.withResolvers();
  let signal;
  controls.approve = async () => {
    server.before = async name => {
      if (name !== 'workspace.documents.page') return;
      signal = calls.at(-1).signal;
      started.resolve();
      await hold.promise;
    };
    topic('workspace.access.changed').next({
      changed: true,
      reason: 'quota-state-changed',
    });
    await started.promise;
    return false;
  };
  try {
    assert.equal(await copy(), 'cancelled');
    assert.equal(signal.aborted, true);
    assert.deepEqual(os.calls, []);
    assert.equal(topic('workspace.access.changed').observed, false);
  } finally {
    hold.resolve();
  }
});

test('a concurrent quota notice while subscribing to a file-free copy is checked before review', async t => {
  const { copy, topic, os, checks, controls } = await setup(t, true);
  const uploads = topic('workspace.access.changed');
  const subscribe = uploads.subscribe.bind(uploads);
  t.mock.method(uploads, 'subscribe', (...args) => {
    const result = subscribe(...args);
    uploads.next({ changed: true, reason: 'quota-state-changed' });
    return result;
  });
  let count;
  controls.approve = () => {
    count = checks.length;
    return true;
  };
  assert.equal(await copy(), 'copied');
  assert.equal(count, 2);
  assert.equal(os.delivered.length, 1);
});
