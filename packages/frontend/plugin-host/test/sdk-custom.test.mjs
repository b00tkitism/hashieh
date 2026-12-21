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
const inline = { name, fields: [field], prefix: '[[', suffix: ']]', mount };
const manifest = {
  apiVersion: '^1.4',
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
  blocks.set(
    'a',
    new Y.Map([
      ['sys:flavour', 'affine:paragraph'],
      ['prop:text', new Y.Text('🌙')],
    ])
  );
  const note = { id: 'note', flavour: 'affine:note', children: [{ id: 'a' }] };
  const parents = new Map([['a', 'note']]);
  function model(id) {
    if (id === 'note') {
      return note;
    }
    const block = blocks.get(id);
    if (block) {
      return {
        id,
        flavour: block.get('sys:flavour'),
        text: block.get('prop:text'),
        children: [...parents]
          .filter(([, parent]) => parent === id)
          .map(([id]) => ({ id })),
      };
    }
  }
  const store = {
    readonly: false,
    getModelsByFlavour: () => [note],
    getBlock: id => ({ model: model(id) }),
    getParent: id => model(parents.get(id)),
    schema: {
      validate(...args) {
        assert.deepEqual(args, ['affine:paragraph', 'affine:note', [flavour]]);
      },
    },
    addBlock(type, props, parent, index) {
      const key = String(blocks.size);
      if (parent === 'note') {
        assert.equal(index, 1);
      }
      parents.set(key, parent);
      blocks.set(key, new Y.Map([['sys:flavour', type]]));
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
          'registerInline',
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
  assert.equal(blocks.size, 1);
  let key;
  handle.transact(() => {
    key = handle.insertCustomBlock(card, 'a');
    handle.insertInline('a', 2, token, attrs);
  });
  assert.equal(handle.block(key).props.count, 0);
  assert.deepEqual(handle.textRuns('a').at(-1).attributes, attrs);
  assert.equal(history.undoStack.length, 1);
  history.undo();
  assert.equal(blocks.size, 1);
  assert.equal(handle.block('a').text, '🌙');
  history.redo();
  const parent = parents.get(key);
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
  const lifetime = { disposed: false };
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
        assert.deepEqual(part.values[0].props, attributes);
        assert.equal(part.values[1], token);
        pieces.push(token);
      } else if (part.markup.includes('affine-text')) {
        pieces.push(part.values[0].insert);
      } else {
        part.values.forEach(inspect);
      }
    };
    inspect(spec.renderer({ delta }));
    assert.equal(pieces.join(''), insert);
    assert.equal(
      pieces.filter(p => p === token).length,
      insert.split(token).length - 1
    );
  }
  lifetime.disposed = true;
  assert(!spec.match({ insert: token, attributes }));
});
