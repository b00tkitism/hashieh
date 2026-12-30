import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const flavour = id + ':example';
const name = id + '.link';
const field = id + '.doc';
const mount = () => ({ dispose() {} });
const block = {
  flavour,
  version: 1,
  defaults: { target: '', count: 0 },
  mount,
};
test('custom block rename and type conversion retain the old wire schema across edits and rollback', async t => {
  const { Contributions } = await loadModule('../src/contributions.ts');
  const { blockAPI } = await loadModule('../src/blocks.ts');
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  const data = doc.getMap('blocks');
  const key = 'example';
  data.set(
    key,
    new Y.Map([
      ['sys:flavour', flavour],
      ['prop:text', new Y.Text('Readable')],
      ['prop:target', 'A'],
      ['prop:count', 7],
    ])
  );
  const view = spec => {
    const contributions = new Contributions();
    contributions.addBlock(spec, { manifest });
    const store = {
      getMirrorId: () => null,
      isEditable: () => true,
      updateBlock(id, props) {
        for (const [name, value] of Object.entries(props)) {
          data.get(id).set('prop:' + name, value);
        }
      },
    };
    return blockAPI(
      data,
      () => {},
      () => ({ store, Text: Y.Text }),
      contributions
    );
  };
  const old = view(block);
  const storage = {
    defaults: block.defaults,
    decode: ({ target, count }) => ({ link: target, amount: String(count) }),
    encode: ({ link, amount }) => ({ target: link, count: Number(amount) }),
  };
  const next = {
    ...block,
    version: 2,
    defaults: { link: '', amount: '0' },
    storage,
  };
  const vector = Y.encodeStateVector(doc);
  const current = view(next);
  const snapshot = current.customBlock(key);
  assert.deepEqual(snapshot.props, { link: 'A', amount: '7' });
  assert.deepEqual(Y.encodeStateVector(doc), vector);
  assert.throws(
    () =>
      current.updateCustomBlock(key, { ...snapshot, props: { amount: '007' } }),
    /Lossy/
  );
  assert.deepEqual(Y.encodeStateVector(doc), vector);
  current.updateCustomBlock(
    key,
    { ...snapshot, props: { amount: '8', link: 'B' } },
    snapshot
  );
  assert.deepEqual(old.customBlock(key).props, { target: 'B', count: 8 });
  assert.throws(
    () => current.updateCustomBlock(key, snapshot, snapshot),
    /changed/
  );
  old.updateCustomBlock(key, {
    flavour,
    text: 'Updated',
    props: { target: 'C', count: 9 },
  });
  assert.deepEqual(current.customBlock(key).props, { link: 'C', amount: '9' });
  assert(!data.get(key).has('prop:amount'));
  data.get(key).set('prop:count', 'invalid');
  assert.throws(() => current.updateCustomBlock(key, snapshot), /invalid/);
  assert.equal(data.get(key).get('prop:count'), 'invalid');
  assert.throws(
    () => view({ ...next, storage: { ...storage, decode: async () => ({}) } }),
    /synchronous/
  );
  assert.throws(
    () =>
      view({
        ...next,
        storage: { ...storage, encode: () => ({ target: '' }) },
      }),
    /Incomplete/
  );
  assert.throws(
    () =>
      view({
        ...next,
        storage: { ...storage, encode: () => ({ target: '', count: 1 }) },
      }),
    /Lossy/
  );
});
test('a field the document lacks reads as its default and is never written unasked', async t => {
  const { Contributions } = await loadModule('../src/contributions.ts');
  const { blockAPI } = await loadModule('../src/blocks.ts');
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  const blocks = doc.getMap('blocks');
  const old = new Y.Map([
    ['sys:flavour', flavour],
    ['prop:text', new Y.Text('Readable')],
    ['prop:target', 'A'],
  ]);
  blocks.set('old', old);
  const contributions = new Contributions();
  contributions.addBlock(block, { manifest });
  const writes = [];
  const store = {
    getMirrorId: () => null,
    isEditable: () => true,
    updateBlock: (id, patch) => writes.push(patch),
  };
  const api = blockAPI(
    blocks,
    () => {},
    () => ({ store, Text: Y.Text }),
    contributions
  );
  const current = api.customBlock('old');
  assert.deepEqual(current.props, { target: 'A', count: 0 });
  // Another client may be setting count. Only the edited field is written.
  api.updateCustomBlock('old', {
    ...current,
    props: { ...current.props, target: 'B' },
  });
  api.updateCustomBlock('old', {
    ...current,
    props: { target: 'A', count: 1 },
  });
  assert.deepEqual(writes, [{ target: 'B' }, { count: 1 }]);
});

test('an archive with a plugin block carries the recovery note', async () => {
  const { archiveNotice } = await loadModule('../src/archive-notice.ts');
  const page = flavour => ({
    blocks: { flavour: 'affine:page', children: [{ flavour, children: [] }] },
  });
  const notice = archiveNotice([page(flavour)], () => 'id');
  assert.equal(notice.blocks.children[0].flavour, 'affine:note');
  assert.equal(archiveNotice([page('affine:note')], assert.fail), undefined);
});

test('copying keeps plugin records in safe mode, when no host exists', async () => {
  class Provider {
    setup() {}
  }
  class LifeCycleWatcher {
    constructor(std) {
      this.std = std;
    }
  }
  const { PluginViewBridge } = await loadModule(
    '../src/editor-lifecycle.ts',
    {},
    {
      './runtime': {},
      '@blocksuite/affine/ext-loader': {
        ViewExtensionProvider: Provider,
        StoreExtensionProvider: Provider,
      },
      '@blocksuite/affine/std': { LifeCycleWatcher },
    }
  );
  const registered = [];
  new PluginViewBridge().setup({
    scope: 'page',
    register: extension => registered.push(extension),
  });
  const used = new Set();
  const spaceDoc = new Y.Doc();
  const undoManager = new Y.UndoManager(spaceDoc.getMap('blocks'));
  const editor = new registered[0]({
    clipboard: { use: fn => used.add(fn), unuse: fn => used.delete(fn) },
    store: { spaceDoc, history: { undoManager } },
  });
  editor.mounted();
  assert.equal(used.size, 1);
  editor.unmounted();
  assert.equal(used.size, 0);
  spaceDoc.destroy();
});

const inline = { name, fields: [field], prefix: '[[', suffix: ']]', mount };
const manifest = {
  sdkVersion: '1.0.0',
  capabilities: ['workspace.write'],
  contributes: { blockFlavours: [flavour], inlineAttributes: [name, field] },
};
const modules = {
  '@blocksuite/affine/store': {
    BlockSchema: { parse: schema => schema },
    internalPrimitives: { Text: value => new Y.Text(value) },
    Text: Y.Text,
    defineBlockSchema: ({ flavour, props, metadata }) => ({
      model: { flavour, props },
      metadata,
    }),
    BlockSchemaExtension: schema => ({ schema }),
  },
};

test('stable registration is synchronous, namespace checked and rolled back on failure', async () => {
  for (const [configure, message] of [
    [
      api => api.registerBlock({ ...block, flavour: 'affine:paragraph' }),
      /Undeclared/,
    ],
    [
      api => api.registerBlock({ ...block, defaults: { text: true } }),
      /Invalid input/,
    ],
    [api => api.registerInline({ ...inline, fields: ['bold'] }), /Undeclared/],
    [api => api.registerBlock(block), /Missing inline/],
    [api => api.registerInline(inline), /Missing schema/],
    [
      api => {
        api.registerBlock(block);
        api.registerBlock(block);
      },
      /duplicate/,
    ],
    [
      async api => {
        api.registerBlock(block);
        api.registerInline(inline);
      },
      /synchronous/,
    ],
  ]) {
    const host = createHost({ modules });
    await host.load([
      fixture(id, manifest, { configure }),
      fixture(dependencyId),
    ]);
    const entry = host.entries.get(id);
    assert.equal(entry.status, 'failed');
    assert.match(entry.reason, message);
    assert.equal(host.entries.get(dependencyId).status, 'configured');
    assert.equal(host.extensions.stores.size, 0);
    assert.equal(host.extensions.views.size, 0);
    assert.equal(host.extensions.schemas.size, 0);
    assert.equal(host.extensions.contributions.has(entry), false);
  }
});

test('custom blocks mirror plain text, preserve independent edits and share native Undo; inline writes are scoped', async t => {
  const host = createHost({ modules });
  const doc = new Y.Doc();
  const blocks = doc.getMap('blocks');
  const create = (id, flavour, children = []) =>
    blocks.set(
      id,
      new Y.Map([
        ['sys:flavour', flavour],
        ['sys:children', Y.Array.from(children)],
      ])
    );
  create('note', 'affine:note', ['a']);
  create('a', 'affine:paragraph').set('prop:text', new Y.Text('🌙'));
  const parentOf = id =>
    [...blocks.keys()].find(key =>
      blocks.get(key).get('sys:children').toArray().includes(id)
    );
  const store = {
    readonly: false,
    root: { id: 'note' },
    isEditable: id => blocks.has(id),
    getModelsByFlavour: () => [{ id: 'note' }],
    // The rule of the real store, which new-blocks.test.mjs uses.
    getMirrorId(id) {
      const parent = parentOf(id);
      const textOf = key => blocks.get(key)?.get('prop:text')?.toString();
      return blocks.get(id)?.get('sys:flavour') === flavour &&
        textOf(parent) === textOf(id)
        ? parent
        : null;
    },
    schema: {
      get: () => undefined,
      safeValidate(...args) {
        assert.deepEqual(args, ['affine:paragraph', 'affine:note', [flavour]]);
        return true;
      },
    },
    addBlock(type, props, parent, index) {
      const key = String(blocks.size);
      if (parent === 'note') {
        assert.equal(index, 1);
      }
      create(key, type);
      const children = blocks.get(parent).get('sys:children');
      children.insert(index ?? children.length, [key]);
      this.updateBlock(key, props);
      return key;
    },
    updateBlock(key, props) {
      for (const [prop, value] of Object.entries(props)) {
        blocks.get(key).set('prop:' + prop, value);
      }
    },
  };
  const rootYDoc = new Y.Doc();
  const workspace = {
    id: 'ws',
    rootYDoc,
    docCollection: {
      docs: new Map([['doc', { loaded: true, spaceDoc: doc }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  host.binding.editor = () => ({ store, Text: Y.Text });
  host.binding.set(workspace, 'doc');
  const history = new Y.UndoManager(blocks);
  const detach = host.binding.attach(doc, history);
  t.after(() => {
    host.binding.set();
    detach();
    history.destroy();
    doc.destroy();
    rootYDoc.destroy();
  });
  let retained;
  await host.load([
    fixture(id, manifest, {
      configure(api) {
        retained = api;
        assert.deepEqual(Object.keys(api).sort(), [
          'registerBlock',
          'registerDatabaseColumn',
          'registerDatabaseView',
          'registerEmbed',
          'registerFileViewer',
          'registerInline',
          'registerRecordType',
        ]);
        api.registerBlock(block);
        api.registerInline(inline);
      },
      activate: ctx => ctx,
    }),
    fixture(
      dependencyId,
      { capabilities: manifest.capabilities },
      { activate: ctx => ctx }
    ),
  ]);
  await host.start();
  assert.throws(() => retained.registerInline(inline), /during configure/);
  // A schema that writes defaults would change notes that are only opened.
  assert.equal(
    host.extensions.schemas.get(flavour).metadata.lazyDefaults,
    true
  );
  const handle = await (await host.activate(id)).docs.current();
  const other = await (await host.activate(dependencyId)).docs.current();
  const card = { flavour, props: { target: 'source' }, text: 'Fallback' };
  const attrs = { [name]: 'target', [field]: 'note' };
  const token = '[[target]]';
  assert.throws(() => handle.insertCustomBlock(card), /transact/);
  assert.throws(
    () => other.transact(() => other.insertCustomBlock(card)),
    /registered/
  );
  assert.throws(
    () => other.transact(() => other.insertInline('a', 2, token, attrs)),
    /Invalid/
  );
  assert.throws(
    () => handle.transact(() => handle.insertInline('a', 1, token, attrs)),
    /Unicode/
  );
  assert.throws(
    () =>
      handle.transact(() =>
        handle.insertInline('a', 2, token, { ...attrs, bold: 'true' })
      ),
    /Invalid/
  );
  assert.throws(
    () => handle.transact(() => handle.insertInline('a', 2, 'partial', attrs)),
    /Invalid/
  );
  assert.throws(
    () =>
      handle.transact(() =>
        handle.insertCustomBlock({ ...card, props: { count: 'bad' } })
      ),
    /invalid/
  );
  assert.throws(
    () => handle.transact(() => handle.insertCustomBlock(card, 'gone')),
    /removed/
  );
  assert.equal(blocks.size, 2);
  let key;
  handle.transact(() => {
    key = handle.insertCustomBlock(card, 'a');
    handle.insertInline('a', 2, token, attrs);
  });
  assert.equal(handle.block(key).props.count, 0);
  assert.deepEqual(handle.textRuns('a').at(-1).attributes, attrs);
  assert.equal(history.undoStack.length, 1);
  history.undo();
  assert.equal(blocks.size, 2);
  assert.equal(handle.block('a').text, '🌙');
  history.redo();
  const parent = parentOf(key);
  const original = blocks.get(key).get('prop:text');
  const fallback = blocks.get(parent).get('prop:text');
  original.format(0, 3, { bold: true });
  const vector = Y.encodeStateVector(doc);
  handle.transact(() => handle.updateCustomBlock(key, card));
  assert.deepEqual(
    Y.encodeStateVector(doc),
    vector,
    'unchanged records should not write'
  );
  handle.transact(() =>
    handle.updateCustomBlock(key, { ...card, props: { target: 'other' } })
  );
  assert.equal(blocks.get(key).get('prop:text'), original);
  assert.equal(blocks.get(parent).get('prop:text'), fallback);
  assert.equal(original.toDelta()[0].attributes.bold, true);
  handle.transact(() =>
    handle.updateCustomBlock(key, { ...card, text: 'Updated' })
  );
  assert.equal(handle.block(parent).text, 'Updated');
  handle.transact(() => handle.setText(parent, 'My own paragraph'));
  handle.transact(() => handle.updateCustomBlock(key, card));
  assert.equal(handle.block(parent).text, 'My own paragraph');
  store.readonly = true;
  assert.throws(
    () => handle.transact(() => handle.updateCustomBlock(key, card)),
    /Read-only/
  );
  await host.enable(id, false);
  assert.equal(host.extensions.schemas.size, 0);
  assert.equal(host.extensions.views.size, 0);
  assert.equal(host.entries.get(id).status, 'pending reload');
});

test('merged tokens keep adjacent text, hidden UTF-16 offsets and empty caret stops', async () => {
  const { inlineSpec } = await loadModule('../src/custom-views.ts');
  const lifetime = { disposed: false, add() {} };
  const spec = inlineSpec(
    {
      lit: {
        html: (strings, ...values) => ({ markup: strings.join(''), values }),
      },
      '@blocksuite/affine/std/inline': { InlineSpecExtension: spec => spec },
    },
    { spec: inline, lifetime }
  );
  const attributes = { [name]: 'target', [field]: 'doc' };
  const token = '[[target]]';
  assert(!spec.match({ insert: token }));
  assert(!spec.match({ insert: '[[target]', attributes }));
  for (const insert of [token, `${token} tail`, `🌙${token}${token} more`]) {
    const delta = { insert, attributes };
    assert(spec.match(delta));
    const pieces = [];
    const inspect = part => {
      if (Array.isArray(part)) {
        return part.forEach(inspect);
      }
      if (typeof part?.markup !== 'string') {
        return;
      }
      if (part.markup.includes('v-text hidden')) {
        const [place, content, text] = part.values;
        assert.deepEqual(content.props.fields, attributes);
        assert.equal(place.start, pieces.join('').length);
        assert.equal(text, token);
        pieces.push(token);
      } else if (part.markup.includes('affine-text')) {
        pieces.push(part.values[0].insert);
      } else {
        part.values.forEach(inspect);
      }
    };
    // The rest of the run is what the real editor of editor-adapters.mjs gives.
    inspect(
      spec.renderer({
        delta,
        startOffset: 0,
        endOffset: insert.length,
        editor: {
          yText: insert,
          isReadonly: false,
          getDeltaByRangeIndex: () => delta,
        },
      })
    );
    assert.equal(pieces.join(''), insert);
    assert.equal(
      pieces.filter(p => p === token).length,
      insert.split(token).length - 1
    );
  }
  lifetime.disposed = true;
  assert(!spec.match({ insert: token, attributes }));
});

test('Z12 viewers require document access and release their place on unload', async () => {
  const { fileViewer } = await loadModule('../src/embeds.ts');
  const { Lifetime } = await loadModule('../src/lifetime.ts');
  const candidates = new Set();
  const workspace = { id: 'notes' };
  const doc = {
    store: { workspace, id: 'document' },
    props: { name: 'row.DAT', type: 'text/csv; charset=utf-8', size: 12 },
  };
  let granted = true;
  let read = 'allowed';
  const binding = { workspace, access: { known: () => ({ read }) } };
  function add(name, spec, declareName = () => {}) {
    const lifetime = new Lifetime();
    const entry = { lifetime, manifest: { id: 'org.example.' + name } };
    const extension = fileViewer(
      { lit: {} },
      { name, mount, maxBytes: 64, ...spec },
      entry,
      candidates,
      {
        binding,
        declareName,
        check(key) {
          assert.equal(key, 'notes.read');
          if (!granted) throw new Error('Denied');
        },
      }
    );
    let config;
    extension.setup({
      addImpl(_name, make) {
        config = make();
      },
    });
    return { matches: (limit = 64) => config.check(doc, limit), lifetime };
  }
  const fallback = add('byName', { extensions: ['dat'] });
  assert.throws(
    () =>
      add('conflict', { mimeTypes: ['text/csv'] }, () => {
        throw new Error('Already registered');
      }),
    /Already registered/
  );
  assert(fallback.matches());
  assert.equal(candidates.size, 1);
  const first = add('byType', { mimeTypes: ['text/csv'] });
  assert(!fallback.matches());
  assert(first.matches());
  assert(!first.matches(11));
  first.lifetime.dispose();
  assert(fallback.matches());
  for (const type of [
    'audio/x-file',
    'IMAGE/png',
    'video/mp4',
    'application/pdf; v=1',
  ]) {
    doc.props.type = type;
    assert(!fallback.matches());
  }
  doc.props.type = 'application/octet-stream';
  read = 'denied';
  assert(!fallback.matches());
  read = 'allowed';
  granted = false;
  assert(!fallback.matches());
  granted = true;
  binding.workspace = { id: 'other' };
  assert(!fallback.matches());
  fallback.lifetime.dispose();
  assert.equal(candidates.size, 0);
});
