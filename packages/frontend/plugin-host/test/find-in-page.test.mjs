import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read',
  write = 'workspace.write';
const paragraph = text => ({ flavour: 'affine:paragraph', text });
const normal = [
  { flavour: 'affine:paragraph', props: { type: 'h1' }, text: 'موضوع' },
  paragraph('😺 one One'),
  paragraph('بخش نخست'),
  {
    flavour: 'affine:list',
    props: { type: 'bulleted' },
    text: 'موضوع بخش دوم',
    children: [paragraph('one')],
  },
  paragraph('last word'),
];
async function setup(t, opts = {}) {
  const reviews = [];
  const s = await collaboration(t, {
    cloud: !!opts.cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities: opts.grants ?? [read, write] },
    review: async change => {
      reviews.push(change);
      return opts.review?.(change) ?? false;
    },
  });
  const { ctx, ws, workspace, server, host } = s;
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.toSorted(),
    hasMore: false,
  });
  const id =
    opts.grants && !opts.grants.includes(write)
      ? 'missing'
      : await ctx.docs.create(ws, {
          title: 'دفتر آزمایش',
          blocks: opts.blocks ?? normal,
        });
  const doc = workspace.docCollection.docs.get(id)?.spaceDoc;
  const blocks = doc?.getMap('blocks');
  const block = text =>
    [...blocks.values()].find(x => x.get('prop:text')?.toString() === text);
  const selections = [],
    scrolls = [],
    expanded = [];
  host.actions.select = places => selections.push(places);
  host.actions.rects = () => [{ height: 20 }];
  const editor = {
    mode: 'page',
    host: {
      isConnected: true,
      closest: () => null,
      ownerDocument: { defaultView: null },
      event: { active: false },
      focus() {
        this.event.active = true;
      },
      store: { spaceDoc: doc, id },
      view: {
        getBlock: key => {
          const item = blocks.get(key);
          if (!item) return;
          return {
            isConnected: true,
            querySelector: () => null,
            sectionCollapsed:
              item.get('prop:collapsed') === true && !expanded.includes(key),
            expandForNavigation: () => expanded.push(key),
            getBoundingClientRect: () => ({ height: 30 }),
            scrollIntoView: () => scrolls.push(key),
          };
        },
      },
    },
  };
  host.binding.view = () => editor;
  if (doc) host.binding.set(workspace, id);
  const api = ctx.find;
  return {
    ...s,
    api,
    editor,
    id,
    doc,
    block,
    blocks,
    reviews,
    selections,
    expanded,
    scrolls,
    start: (query, options) => api.start(ws, id, query, options),
    next: (item, options) => api.next(ws, id, item, options),
    previous: item => api.previous(ws, id, item),
    highlight: range => api.highlight(ws, id, range),
    replace: (item, text, opts) => api.requestReplace(ws, id, item, text, opts),
    show: (query, options) => api.showNative(ws, id, query, options),
  };
}

test('find follows the actual page in order, wraps in both directions and reveals folded matches for this reader only', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('find-in-page'));
  const {
    id,
    ws,
    start,
    block,
    next,
    previous,
    scrolls,
    selections,
    expanded,
  } = s;
  const title = block('موضوع');
  title.set('prop:collapsed', true);
  const a = await start('one');
  const b = await next(a);
  const c = await next(b);
  assert.equal(a.docId, id);
  assert.equal(a.total, 3);
  assert.equal(a.index, 0);
  assert.equal(a.blockId, block('😺 one One').get('sys:id'));
  assert.equal(a.start, 3);
  assert.equal(a.expected, 'one');
  assert.equal(b.start, 7);
  assert.equal(b.expected, 'One');
  assert.equal(c.blockId, block('one').get('sys:id'));
  assert.deepEqual(await next(c), a);
  assert.deepEqual(await previous(a), c);
  assert.equal(selections.length, 5);
  assert.deepEqual(selections[0], [
    { workspace: ws.id, doc: id, id: a.blockId, offset: 3, length: 3 },
  ]);
  assert.deepEqual(scrolls, [
    a.blockId,
    b.blockId,
    c.blockId,
    a.blockId,
    c.blockId,
  ]);
  assert.deepEqual(expanded, [title.get('sys:id')]);
  assert.equal(title.get('prop:collapsed'), true);
  assert.equal((await start('one', { matchCase: true })).total, 2);
  assert.equal((await start('بخش')).total, 2);
  assert.equal(await start('absent'), null);
});
test('literal matching, exact UTF-16 ranges, and atomic inline references', async t => {
  const s = await setup(t, {
    blocks: [paragraph('a+b 😸 تست تست'), paragraph('برای کاربر')],
  });
  const { start, block, highlight, selections } = s;
  const b = block('a+b 😸 تست تست');
  const key = b.get('sys:id');
  assert.equal((await start('a+b')).total, 1);
  await highlight({ blockId: key, start: 4, expected: '😸' });
  assert.equal(selections.at(-1)[0].length, 2);
  await assert.rejects(highlight({ blockId: key, start: 4, expected: '😺' }), {
    code: 'stale',
  });
  const rich = block('برای کاربر').get('prop:text');
  rich.format(5, 5, { reference: { type: 'LinkedPage', pageId: 'private' } });
  assert.equal(await start('کاربر'), null);
  assert.equal(await start('برای کاربر'), null);
  assert.equal((await start('برای')).total, 1);
  for (const query of ['', 'a'.repeat(1025), '\ud800', 4, 'a\u202Eb'])
    await assert.rejects(start(query), { code: 'invalid' });
  for (const opts of [{ matchCase: 5 }, { query: 'a' }])
    await assert.rejects(start('a', opts), { code: 'invalid' });
});
test('an approved replacement preserves rich text and unrelated notes and a cancelled one changes nothing', async t => {
  let approve = false;
  const s = await setup(t, { review: () => approve });
  const { start, replace, block, reviews, id } = s;
  const text = block('😺 one One').get('prop:text');
  text.format(3, 3, { bold: true });
  const item = await start('one');
  assert.equal(await replace(item, 'جایگزین'), 'cancelled');
  assert.equal(text.toString(), '😺 one One');
  assert.equal(reviews[0].kind, 'find-replace');
  assert.equal(reviews[0].doc.id, id);
  assert.equal(reviews[0].doc.title, 'دفتر آزمایش');
  assert.equal(reviews[0].before, 'one');
  assert.equal(reviews[0].after, 'جایگزین');
  approve = true;
  assert.equal(await replace(item, 'جایگزین'), 'saved');
  assert.equal(text.toString(), '😺 جایگزین One');
  assert(
    text.toDelta().some(run => run.insert === 'جایگزین' && run.attributes.bold)
  );
  assert(block('last word'));
  await assert.rejects(replace(item, 'again'), { code: 'stale' });
  assert.equal(reviews.length, 2);
  const second = await start('one');
  assert.equal(await replace(second, ''), 'saved');
  assert.equal(text.toString(), '😺 جایگزین ');
});
test('the same visible word after a concurrent delete and reinsert is stale. Approval grants no retry', async t => {
  let change;
  const s = await setup(t, {
    cloud: true,
    review: () => {
      change();
      return true;
    },
  });
  const { block, start, replace, next, reviews, host, workspace, id } = s;
  const text = block('😺 one One').get('prop:text');
  const item = await start('one');
  change = () => {
    text.delete(3, 3);
    text.insert(3, 'one');
  };
  await assert.rejects(replace(item, 'new'), { code: 'stale' });
  await assert.rejects(next(item), { code: 'stale' });
  assert.equal(text.toString(), '😺 one One');
  const updated = await start('one');
  change = () => host.binding.set(workspace);
  await assert.rejects(replace(updated, 'other'), { code: 'closed' });
  host.binding.set(workspace, id);
  assert.equal(text.toString(), '😺 one One');
  assert.equal(reviews.length, 2);
});
test('find checks read and fresh write rights, the exact editor, current account and grants before applying', async t => {
  let approve;
  const s = await setup(t, {
    cloud: true,
    review: () => {
      approve();
      return true;
    },
  });
  const { host, server, workspace, id, start, next, replace, block, reviews } =
    s;
  const readOnly = () => host.binding.set(workspace, id, true);
  readOnly();
  const item = await start('one');
  await assert.rejects(replace(item, 'change'), { code: 'read_only' });
  assert.equal(reviews.length, 0);
  host.binding.set(workspace, id, false);
  let permitted = true;
  host.binding.permission = async (_, action, key, mode) => {
    assert.equal(action, 'Doc_Update');
    assert.equal(key, id);
    assert.equal(mode, 'fresh');
    return permitted;
  };
  approve = () => {
    permitted = false;
  };
  await assert.rejects(replace(await start('one'), 'after'), {
    code: 'permission_denied',
  });
  permitted = true;
  const current = await start('one');
  await assert.rejects(next({ ...current, index: 100 }), { code: 'stale' });
  approve = () => server.account$.next({ id: 'bob' });
  await assert.rejects(replace(current, 'change'), { code: 'closed' });
  assert(block('😺 one One'));
  const original = await setup(t, { cloud: true });
  original.server.catalog = (_, scope) => ({
    ...scope,
    ids: [],
    hasMore: false,
  });
  await assert.rejects(original.start('one'), { code: 'permission_denied' });
  const missing = await setup(t, { grants: [] });
  await assert.rejects(missing.start('one'), { code: 'missing_capability' });
});
test('abort and grant loss dismiss review without applying. Switching documents closes a search', async t => {
  const opened = Promise.withResolvers();
  const s = await setup(t, {
    review: () => {
      opened.resolve();
      return new Promise(() => {});
    },
  });
  const { host, workspace, start, replace, block, next } = s;
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(start('one', { signal: cancel.signal }), {
    name: 'AbortError',
  });
  const item = await start('one');
  const pending = replace(item, 'X');
  await opened.promise;
  host.grants.set(host.entries.get(plugin), [write], false);
  await assert.rejects(pending, { code: 'permission_denied' });
  assert(block('😺 one One'));
  host.binding.set(workspace);
  await assert.rejects(next(item), { code: 'closed' });
});
async function shortReview(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Still open')), 500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
test('starting the latest query retires an older, slower lookup even when no match was found', async t => {
  for (const word of ['بخش', 'absent']) {
    const { start, next, server, selections } = await setup(t, { cloud: true });
    const ready = Promise.withResolvers(),
      resume = Promise.withResolvers();
    let hold = true;
    server.before = async name => {
      if (name !== 'workspace.documents.page' || !hold) return;
      hold = false;
      ready.resolve();
      await resume.promise;
    };
    const old = start('one');
    const stale = assert.rejects(old, { code: 'stale' });
    await ready.promise;
    const current = await start(word);
    resume.resolve();
    await stale;
    if (word === 'absent') {
      assert.equal(current, null);
      assert.equal(selections.length, 0);
    } else {
      assert.equal(current.expected, word);
      assert.equal((await next(current)).index, 1);
      assert.equal(selections.length, 2);
    }
  }
});
test('new queries invalidate old replacements before waiting for a network response', async t => {
  const { start, replace, server, block, reviews } = await setup(t, {
    cloud: true,
    review: () => true,
  });
  const old = await start('one');
  const ready = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let hold = true;
  server.before = async name => {
    if (!hold || name !== 'workspace.documents.page') return;
    hold = false;
    ready.resolve();
    await resume.promise;
  };
  const next = start('بخش');
  await ready.promise;
  try {
    await assert.rejects(replace(old, 'new'), { code: 'stale' });
    assert.equal(reviews.length, 0);
    assert(block('😺 one One'));
  } finally {
    resume.resolve();
    await next;
  }
});
test('a later search cannot reclassify a committed change awaiting local storage as stale', async t => {
  const s = await setup(t, { review: () => true });
  const first = await s.start('one');
  const ready = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const documents = s.host.binding.documents;
  s.host.binding.documents = function (workspace) {
    const base = documents.call(this, workspace);
    return {
      ...base,
      async saved(...args) {
        ready.resolve();
        await resume.promise;
        return base.saved(...args);
      },
    };
  };
  const saved = s.replace(first, 'fixed');
  saved.catch(() => {});
  await ready.promise;
  assert(s.block('😺 fixed One'));
  try {
    assert.equal((await s.start('one')).total, 2);
  } finally {
    resume.resolve();
  }
  assert.equal(await saved, 'saved');
});
test('an unattended replacement closes automatically on navigation or revocation', async t => {
  for (const action of ['navigation', 'denial', 'writeLoss', 'newSearch']) {
    const ready = Promise.withResolvers();
    const s = await setup(t, {
      review: () => {
        ready.resolve();
        return new Promise(() => {});
      },
    });
    const review = s.replace(await s.start('one'), 'Changed');
    review.catch(() => {});
    await ready.promise;
    if (action === 'navigation') s.host.binding.set(s.workspace);
    else if (action === 'newSearch') await s.start('بخش');
    else {
      s.host.binding.access = {
        known: () => ({
          read: action === 'writeLoss' ? 'allowed' : 'denied',
          write: 'denied',
        }),
        refresh() {},
      };
      s.host.binding.accessChanged.emit();
    }
    await assert.rejects(shortReview(review), {
      code:
        action === 'navigation'
          ? 'closed'
          : action === 'newSearch'
            ? 'stale'
            : 'permission_denied',
    });
    assert(s.block('😺 one One'));
  }
});
test('native window search is opt-in, keeps counts private and never starts after the view changes', async t => {
  const { show, host, workspace } = await setup(t);
  await assert.rejects(show('first'), { code: 'unavailable' });
  const shown = [];
  host.binding.nativeFind = async () => value => shown.push(value);
  assert.equal(await show('بخش'), undefined);
  assert.deepEqual(shown, ['بخش']);
  host.binding.nativeFind = async () => {
    host.binding.set(workspace);
    return value => shown.push(value);
  };
  await assert.rejects(show('other'), { code: 'closed' });
  assert.deepEqual(shown, ['بخش']);
});
