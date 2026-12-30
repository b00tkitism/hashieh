import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const write = 'workspace.write';
const external = 'embeds.external';
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const block = (kind, props) => ({ flavour: 'affine:embed-' + kind, props });
const sync = pageId => block('synced-doc', { pageId, caption: 'نمونه' });
const github = number =>
  block('github', {
    url: 'https://github.com/example/cards/issues/' + number,
    caption: 'Fix',
    style: 'horizontal',
  });
const html = block('html', {
  html: '<p>First line</p><p><strong>ایران</strong> &amp; text</p>',
});
async function setup(t, cloud = false, permissions = [read, write, external]) {
  const calls = [];
  const approval = { review: () => true };
  const page = await collaboration(t, {
    hostClass: app.Host,
    manifest: { capabilities: permissions },
    cloud,
    personal: true,
    review: async change => {
      calls.push(change);
      return approval.review(change);
    },
  });
  const { ctx, ws, server } = page;
  const target = await ctx.docs.create(ws, { title: 'Private target' });
  const other = await ctx.docs.create(ws, { title: 'Other target' });
  const id = await ctx.docs.create(ws, {
    title: 'Main',
    blocks: [{ flavour: 'affine:paragraph', text: 'Good' }],
  });
  const visible = new Set([id, target, other]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => visible.has(k)).toSorted(),
    hasMore: false,
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const parent = doc.blocks().find(x => x.flavour === 'affine:note').id;
  const first = doc.block(parent).children[0];
  const api = ctx.nativeEmbeds;
  return {
    ...page,
    visible,
    calls,
    approval,
    doc,
    id,
    parent,
    first,
    target,
    other,
    insert: (block, at = { parent }, opts) =>
      api.requestInsert(ws, id, { ...at, block }, opts),
    update: (state, block, opts) =>
      api.requestUpdate(
        ws,
        id,
        { blockId: state.blockId, version: state.version, block },
        opts
      ),
    get: key => api.get(ws, id, key),
  };
}

test('synced note embeds use native block IDs, retain order and check both endpoints on every read and change', async t => {
  const {
    ctx,
    id,
    doc,
    insert,
    update,
    get,
    calls,
    target,
    other,
    first,
    parent,
    visible,
  } = await setup(t, true);
  assert(ctx.env.supports('native-embeds'));
  const { blockId, status } = await insert(sync(target), {
    parent,
    before: first,
  });
  assert.equal(status, 'inserted');
  assert.equal(calls[0].kind, 'native-embed');
  assert.equal(calls[0].doc.id, id);
  assert.equal(calls[0].after.target.name, 'Private target');
  assert.deepEqual(doc.block(parent).children, [blockId, first]);
  assert.equal(doc.block(blockId).props.pageId, target);
  const old = await get(blockId);
  assert.deepEqual(old.block, sync(target));
  const result = await update(old, sync(other));
  assert.deepEqual(result, { status: 'updated', blockId });
  assert.equal(calls[1].before.target.id, target);
  assert.equal(doc.block(blockId).props.pageId, other);
  await assert.rejects(update(old, sync(target)), stale);
  assert.equal(calls.length, 2);
  visible.delete(other);
  await assert.rejects(get(blockId), denied);
  await assert.rejects(insert(sync(other)), denied);
  await assert.rejects(insert(sync(id)), invalid);
  assert.equal(calls.length, 2);
  assert.equal(doc.block(first).text, 'Good');
});

test('native website previews derive their own identifiers and reset obsolete details on a new address', async t => {
  const { insert, update, get, doc, calls } = await setup(t);
  const samples = [
    github(23),
    block('youtube', { url: 'https://www.youtube.com/watch?v=abcDef_45-y' }),
    block('figma', {
      url: 'https://www.figma.com/design/abcdefghijklmnopqrstuv/Sketch',
    }),
    block('loom', {
      url: 'https://www.loom.com/share/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
    }),
    block('iframe', {
      url: 'https://docs.google.com/document/d/abcdefgh1234/edit?usp=sharing',
    }),
  ];
  for (const input of samples) {
    const { blockId } = await insert(input);
    assert.equal(calls.at(-1).after.url, input.props.url);
    const raw = doc.block(blockId);
    assert.equal(raw.flavour, input.flavour);
    assert.equal(raw.props.url, input.props.url);
    const state = await get(blockId);
    assert.equal(state.block.props.url, input.props.url);
    const edited = { ...input, props: { ...input.props, caption: 'New text' } };
    assert.equal((await update(state, edited)).status, 'updated');
    assert.equal(doc.block(blockId).props.caption, 'New text');
    if (input.flavour === 'affine:embed-github') {
      assert.equal(raw.props.owner, 'example');
      assert.equal(raw.props.repo, 'cards');
      assert.equal(raw.props.githubId, '23');
      assert.equal(raw.props.githubType, 'issue');
      const current = await get(blockId);
      await update(current, github(24));
      assert.equal(doc.block(blockId).props.githubId, '24');
    }
    if (input.flavour === 'affine:embed-youtube')
      assert.equal(raw.props.videoId, 'abcDef_45-y');
    if (input.flavour === 'affine:embed-loom')
      assert.equal(raw.props.videoId, input.props.url.split('/').at(-1));
  }
  const { blockId } = await insert(html);
  assert.equal(doc.block(blockId).props.html, html.props.html);
  assert.equal((await get(blockId)).block.props.html, html.props.html);
  assert.equal(calls.at(-1).after.html, html.props.html);
});

test('invalid input, executable markup and inappropriate locations fail without prompting or writing', async t => {
  const { doc, insert, parent, calls } = await setup(t);
  const before = doc.blocks();
  const inputs = [
    block('github', { url: 'https://example.test/team/note/issues/12' }),
    block('github', { url: 'https://github.com/a/b/issues/12?extra=true' }),
    block('youtube', { url: 'https://not-youtube.com/watch?v=abcDef_45-y' }),
    block('youtube', {
      url: 'https://www.youtube.com/watch?v=abcDef_45-y',
      videoId: 'different',
    }),
    block('loom', { url: 'https://app@www.loom.com/share/example' }),
    block('figma', {
      url: 'https://badfigma.com/file/abcdefghijklmnopqrstuv/Title',
    }),
    block('iframe', { url: 'https://example.test' }),
    block('iframe', {
      url: 'https://docs.google.com/document/d/Test/edit?usp=sharing',
      iframeUrl: 'https://example.test',
    }),
    block('iframe', { url: 'javascript:void(0)' }),
    block('html', { html: '<script>show()</script>' }),
    block('html', { html: '<a href="https://example.test">link</a>' }),
    block('html', { html: '<p style="color:red">text</p>' }),
    block('html', { html: '<p>unclosed' }),
    block('html', { html: '<p>ok</p>', design: 'raw' }),
    block('synced-doc', { pageId: 'a', params: { blockIds: ['b'] } }),
    block('synced-doc', { pageId: '..' }),
    block('unknown', {}),
  ];
  for (const input of inputs) await assert.rejects(insert(input), invalid);
  await assert.rejects(insert(html, { parent, before: 'not-a-child' }), stale);
  doc.transact(() => {
    for (const input of [html, github(4), sync('any')])
      assert.throws(() => doc.insertBlock(parent, input), invalid);
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(doc.blocks(), before);
});

test('reviewing the same change twice cannot reuse consent. Changes to the target, access or insertion point cancel the write', async t => {
  const s = await setup(t, true);
  const {
    target,
    other,
    approval,
    doc,
    insert,
    update,
    get,
    visible,
    parent,
    first,
    calls,
    host,
  } = s;
  const original = doc.block(parent).children;
  approval.review = () => false;
  assert.deepEqual(await insert(sync(target)), { status: 'cancelled' });
  assert.deepEqual(doc.block(parent).children, original);
  approval.review = () => {
    visible.delete(target);
    return true;
  };
  await assert.rejects(insert(sync(target)), denied);
  visible.add(target);
  approval.review = () => {
    doc.transact(() =>
      doc.insertBlock(parent, { flavour: 'affine:divider' }, first)
    );
    return true;
  };
  await assert.rejects(insert(sync(target), { parent, before: first }), stale);
  approval.review = () => true;
  const { blockId } = await insert(sync(target));
  const before = await get(blockId);
  approval.review = () => {
    doc.transact(() => doc.setText(first, 'Unrelated'));
    return true;
  };
  await update(before, sync(other));
  assert.equal(doc.block(first).text, 'Unrelated');
  const current = await get(blockId);
  approval.review = () => {
    host.binding.permission = async () => false;
    return true;
  };
  await assert.rejects(update(current, sync(target)), denied);
  assert.equal(doc.block(blockId).props.pageId, other);
  assert.equal(calls.length, 6);
  host.binding.permission = async () => undefined;
  await assert.rejects(update(current, sync(target)), { code: 'offline' });
  assert.equal(calls.length, 6);
});

test('reads, writes and external previews have separate grants. Abort and disable prevent late commits', async t => {
  const { host, approval, insert, get, target, calls, doc, parent } =
    await setup(t);
  const entry = host.entries.get(plugin);
  const grant = (name, value) => host.grants.set(entry, [name], value);
  grant(external, false);
  await assert.rejects(insert(github(3)), denied);
  const { blockId } = await insert(sync(target));
  grant(write, false);
  await get(blockId);
  await assert.rejects(insert(html), denied);
  grant(write, true);
  grant(read, false);
  await assert.rejects(get(blockId), denied);
  grant(read, true);
  const cancel = new AbortController();
  approval.review = () => {
    cancel.abort();
    return true;
  };
  await assert.rejects(insert(html, { parent }, { signal: cancel.signal }), {
    name: 'AbortError',
  });
  const hold = Promise.withResolvers();
  const shown = Promise.withResolvers();
  approval.review = () => {
    shown.resolve();
    return hold.promise;
  };
  const pending = insert(html);
  await shown.promise;
  assert(calls.at(-1).signal);
  grant(write, false);
  hold.resolve(true);
  await assert.rejects(pending, denied);
  assert.equal(doc.blocks().filter(b => b.flavour === html.flavour).length, 0);
  grant(write, true);
  const before = doc.block(parent).children;
  approval.review = () => {
    doc.transact(() => doc.deleteBlock(blockId));
    return true;
  };
  await assert.rejects(insert(html, { parent, before: blockId }), stale);
  assert.equal(doc.block(parent).children.length, before.length - 1);
});

test('undefined is omission, null removes the caption, and a no-op never opens review', async t => {
  const { insert, update, get, calls, doc } = await setup(t);
  const { blockId } = await insert(github(12));
  const omission = n =>
    block('github', {
      url: github(n).props.url,
      style: undefined,
      caption: undefined,
    });
  const state = await get(blockId);
  await assert.rejects(update(state, omission(12)), invalid);
  assert.equal(calls.length, 1);
  await update(state, omission(13));
  assert.equal(calls[1].after.caption, 'Fix');
  assert.equal(calls[1].after.style, 'horizontal');
  assert.equal(doc.block(blockId).props.caption, 'Fix');
  await update(
    await get(blockId),
    block('github', { url: github(13).props.url, caption: null })
  );
  assert.equal(calls[2].after.caption, null);
  assert.equal(doc.block(blockId).props.caption, null);
});

test('read-only pages cannot change embeds, and versions expire on a change and reversal, account switch or grant loss', async t => {
  const {
    host,
    server,
    workspace,
    id,
    insert,
    update,
    get,
    target,
    other,
    calls,
    approval,
  } = await setup(t, true);
  const { blockId } = await insert(sync(target));
  host.binding.set(workspace, id, true);
  const previous = await get(blockId);
  await assert.rejects(update(previous, sync(other)), { code: 'read_only' });
  assert.equal(calls.length, 1);
  host.binding.set(workspace, id, false);
  const row = workspace.docCollection.docs
    .get(id)
    .spaceDoc.getMap('blocks')
    .get(blockId);
  approval.review = () => {
    row.set('prop:pageId', other);
    assert.equal(row.get('prop:pageId'), other);
    row.set('prop:pageId', target);
    return true;
  };
  await assert.rejects(update(previous, sync(other)), stale);
  assert.equal(row.get('prop:pageId'), target);
  const fresh = await get(blockId);
  assert.notEqual(fresh.version, previous.version);
  const entry = host.entries.get(plugin);
  host.grants.set(entry, [read], false);
  host.grants.set(entry, [read], true);
  await assert.rejects(update(fresh, sync(other)), stale);
  const current = await get(blockId);
  approval.review = () => {
    server.account$.next({ id: 'bob', label: 'Bob' });
    server.account$.next({ id: 'alice', label: 'Alice' });
    return true;
  };
  await assert.rejects(update(current, sync(other)), { code: 'closed' });
  await assert.rejects(update(current, sync(other)), stale);
  assert.equal(calls.length, 3);
  assert.equal(row.get('prop:pageId'), target);
});

test('a late approval cannot change an embed after disabling the extension', async t => {
  const { host, workspace, id, insert, approval, calls } = await setup(t);
  const blocks = workspace.docCollection.docs.get(id).spaceDoc.getMap('blocks');
  const before = blocks.size;
  const wait = Promise.withResolvers();
  const shown = Promise.withResolvers();
  approval.review = () => {
    shown.resolve();
    return wait.promise;
  };
  const failed = assert.rejects(insert(html), { code: 'disposed' });
  await shown.promise;
  await host.disable(host.entries.get(plugin));
  assert(calls[0].signal.aborted);
  wait.resolve(true);
  await failed;
  assert.equal(blocks.size, before);
});
