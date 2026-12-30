import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { ActiveViews } = await loadModule('../src/active-views.ts');
const { blockRevision, isTargetValid } = await loadModule('../src/targets.ts');

function note(texts) {
  const spaceDoc = new Y.Doc();
  for (const [key, text] of Object.entries(texts)) {
    spaceDoc.getMap('blocks').set(
      key,
      new Y.Map([
        ['sys:flavour', 'affine:paragraph'],
        ['sys:children', new Y.Array()],
        ['prop:text', new Y.Text(text)],
      ])
    );
  }
  return { loaded: true, spaceDoc };
}

const command = (name, editor) => ({
  id: `test.${name}`,
  title: name,
  editor: { surfaces: ['slash'], ...editor },
});
const commands = [
  { id: 'test.plain', title: 'plain' },
  command('any'),
  command('write', { write: true }),
  command('text', { selection: 'text' }),
  command('caret', { selection: 'caret' }),
  command('block', { selection: 'block' }),
  command('code', { flavours: ['affine:code'] }),
];

async function setup() {
  const host = createHost();
  const documents = {
    a: note({ one: 'first line', two: 'second' }),
    b: note({ other: 'other' }),
  };
  const workspace = {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(Object.entries(documents)),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  host.binding.set(workspace, 'a');
  await host.load([
    fixture(
      id,
      { capabilities: ['workspace.write'], contributes: { commands } },
      { activate: ctx => ctx }
    ),
  ]);
  await host.start();
  const ctx = await host.activate(id);
  const at = (doc, block, offset = -1, length = 0) => {
    const blocks = documents[doc].spaceDoc.getMap('blocks');
    const text = blocks.get(block).get('prop:text').toString();
    return {
      workspace: 'notes',
      doc,
      id: block,
      offset,
      length,
      selected: offset < 0 ? '' : text.slice(offset, offset + length),
      flavour: 'affine:paragraph',
      writable: true,
      revision: blockRevision(blocks, block),
    };
  };
  return { host, ctx, workspace, documents, at };
}

test('one set of rules decides for every way to start a command', async () => {
  const { host, at } = await setup();
  const { actions } = host;
  const runs = (targets, source = 'shortcut') =>
    commands
      .filter(({ id }) => actions.resolve(id, targets, source))
      .map(({ title }) => title)
      .join();
  const block = at('a', 'one');
  const caret = at('a', 'one', 2);
  const text = at('a', 'one', 0, 5);
  actions.canWrite = () => true;
  assert.equal(runs([]), 'plain,any,write');
  actions.canWrite = () => false;
  assert.equal(runs([]), 'plain,any');
  assert.equal(runs([block]), 'plain,any,write,block');
  assert.equal(runs([caret]), 'plain,any,write,caret');
  assert.equal(runs([text]), 'plain,any,write,text');
  assert.equal(runs([text], 'palette'), 'plain,any,write,text');
  assert.equal(runs([{ ...text, writable: false }]), 'plain,any,text');
  assert.equal(
    runs([{ ...block, flavour: 'affine:code' }]),
    'plain,any,write,block,code'
  );
  // A range of blocks can end at the start of a line.
  assert.equal(runs([text, at('a', 'two', 0)]), 'plain,any,write,text');
  assert.equal(runs([block, at('a', 'two')]), 'plain,any,write,block');
  assert.equal(runs([text], 'slash'), 'any,write,text');
  assert.equal(runs([text], 'toolbar'), '');
  assert.equal(actions.resolve('test.any', [text], 'palette').at, text);
  assert.equal(
    actions.resolve('test.any', [text, block], 'palette').at,
    undefined
  );
});

test('presenters see how a command was started and can hide it', async () => {
  const { host, ctx, at } = await setup();
  const sources = [];
  ctx.commands.present('test.any', (_, source) => {
    sources.push(source);
    return source !== 'shortcut' && 'Shown';
  });
  const found = source =>
    host.actions.resolve('test.any', [at('a', 'one')], source);
  assert.equal(found('shortcut'), undefined);
  assert.equal(found('palette').item.title, 'Shown');
  assert.equal(found('slash').item.title, 'Shown');
  assert.deepEqual(sources, ['shortcut', 'palette', 'slash']);
});

test('markers are kept for each note', async () => {
  const { host, ctx } = await setup();
  const marker = ctx.ui.registerBlockMarkers('test.write');
  const [entry] = host.actions.markers;
  marker.set('a', ['one', 'two']);
  marker.set('b', ['other']);
  assert.equal(entry.docs.size, 2);
  marker.set('a', ['one']);
  assert.deepEqual(
    [...entry.docs].map(([doc, ids]) => [doc, [...ids]]),
    [
      ['a', ['one']],
      ['b', ['other']],
    ]
  );
  marker.set('a', []);
  assert.deepEqual([...entry.docs.keys()], ['b']);
  host.binding.set({ ...host.binding.workspace, id: 'elsewhere' }, 'a');
  marker.set('a', ['one']);
  assert.deepEqual([...entry.docs.keys()], ['a']);
});

test('closing a peek view returns to the note behind it', async () => {
  const { host, workspace } = await setup();
  const { binding } = host;
  binding.set(workspace);
  let switched = 0;
  const views = new ActiveViews(binding, () => switched++);
  const show = (id, options) =>
    views.show({ provider: id, workspace, id, readonly: false, ...options });
  const state = () => [
    binding.activeDocId,
    binding.readOnly,
    views.current?.provider,
  ];
  const page = show('a', { readonly: true });
  const peek = show('b', { overlay: true });
  assert.deepEqual(state(), ['b', false, 'b']);
  // Hidden behind the peek view.
  page.setReadonly(false);
  page.setReadonly(true);
  assert.deepEqual(state(), ['b', false, 'b']);
  const behind = show('a', { provider: 'pane' });
  assert.deepEqual(state(), ['b', false, 'b']);
  assert.equal(switched, 2);
  peek.setReadonly(true);
  assert.deepEqual(state(), ['b', true, 'b']);
  behind.dispose();
  peek.dispose();
  peek.dispose();
  assert.deepEqual(state(), ['a', true, 'a']);
  // Another workspace was opened before the old page went away.
  const last = show('b', { overlay: true });
  binding.set({ ...workspace, id: 'next' });
  last.dispose();
  assert.equal(binding.workspace.id, 'next');
  assert.equal(binding.activeDocId, undefined);
  page.dispose();
  assert.equal(binding.activeDocId, undefined);
  assert.equal(binding.readOnly, false);
});

test('a target is valid until its block, note or access changes', async () => {
  const { host, workspace, documents, at } = await setup();
  const { binding } = host;
  const valid = target => isTargetValid(binding, target);
  const { spaceDoc } = documents.a;
  const blocks = spaceDoc.getMap('blocks');
  const one = blocks.get('one');
  // Runs a change on another device, which may be offline for long.
  const remote = change => {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
    peer.transact(() => change(peer.getMap('blocks')));
    Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  };
  const block = at('a', 'one');
  const text = at('a', 'one', 0, 5);
  assert(valid(block) && valid(text));
  for (const wrong of [
    { workspace: 'other' },
    { doc: 'missing' },
    { id: 'missing' },
    { flavour: 'affine:list' },
    { offset: 8 },
    { offset: -2 },
    { length: -1 },
    { selected: 'other' },
    { revision: undefined },
  ]) {
    assert(!valid({ ...text, ...wrong }), JSON.stringify(wrong));
  }
  // Neither other blocks nor the lines below belong to the target.
  remote(all => all.get('two').get('prop:text').insert(0, 'x'));
  one.get('sys:children').push(['two']);
  assert(valid(block) && valid(text));
  // Text after the selection counts too, also if it is taken back.
  remote(all => all.get('one').get('prop:text').insert(8, 'x'));
  assert(!valid(block) && !valid(text));
  const after = at('a', 'one');
  one.get('prop:text').delete(8, 1);
  assert(!valid(after) && !valid(block));
  for (const change of [
    all => all.get('one').get('prop:text').format(0, 2, { bold: true }),
    all => all.get('one').set('prop:type', 'h1'),
    all => all.delete('one'),
  ]) {
    const held = at('a', 'one');
    assert(valid(held));
    remote(change);
    assert(!valid(held), String(change));
  }
  // Undo brings the block back as a new one.
  const undo = new Y.UndoManager(blocks);
  const two = at('a', 'two');
  blocks.delete('two');
  undo.undo();
  assert(!valid(two));
  assert(valid(at('a', 'two')));
  // A target that was only read stays valid in a read-only note.
  const writable = at('a', 'two');
  binding.readOnly = true;
  assert(!valid(writable));
  assert(valid({ ...writable, writable: false }));
  binding.readOnly = false;
  // It can belong to a note that is not in front, unless access was refused.
  const other = at('b', 'other');
  assert(valid(other));
  let access = { read: 'allowed', write: 'denied' };
  binding.access = { known: () => access, refresh() {}, watch: () => () => {} };
  assert(!valid(other));
  assert(valid({ ...other, writable: false }));
  access = { read: 'denied', write: 'denied' };
  assert(!valid({ ...other, writable: false }));
  binding.access = undefined;
  documents.b.loaded = false;
  assert(!valid(other));
  binding.set({ ...workspace, id: 'next' }, 'a');
  assert(!valid(writable));
});

test('settings show the keys that work on this device', async t => {
  const { default: React, act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const window = new Window();
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  t.after(() => {
    Object.assign(globalThis, previous);
    window.close();
  });
  const labels = new Proxy({}, { get: (_, key) => () => key });
  const shortcuts = [
    'Alt+Shift+KeyC',
    '$mod+Shift+G',
    'Alt+Digit1',
    '$mod+KeyK $mod+KeyS',
    'F8',
  ];
  const host = createHost();
  await host.load([
    fixture(id, {
      contributes: {
        commands: [
          ...shortcuts.map((keybinding, i) => ({
            id: `test.c${i}`,
            title: `c${i}`,
            keybinding,
          })),
          command('slash', { aliases: ['cut'] }),
        ],
      },
    }),
  ]);
  const shown = async platform => {
    const { PluginRow } = await loadModule(
      '../src/plugin-row.tsx',
      {
        React,
        window,
        document: window.document,
        navigator: { platform, userAgent: window.navigator.userAgent },
      },
      {
        react: React,
        '@affine/i18n': { I18n: labels, useI18n: () => labels },
        './runtime': { host, usePluginRevision: () => 0 },
      }
    );
    const element = window.document.createElement('div');
    const root = createRoot(element);
    await act(async () =>
      root.render(
        createElement(PluginRow, {
          entry: host.entries.get(id),
          runtime: host,
          busy: false,
          open: true,
          toggle() {},
          perform() {},
        })
      )
    );
    const keys = [...element.querySelectorAll('.ext-command kbd')];
    const texts = keys.map(({ textContent }) => textContent);
    await act(async () => root.unmount());
    return texts;
  };
  assert.deepEqual(await shown('Linux x86_64'), [
    'Alt+Shift+C',
    'Ctrl+Shift+G',
    'Alt+1',
    'Ctrl+K Ctrl+S',
    'F8',
    '/cut',
  ]);
  // Option alone types text there, so the host adds Command.
  assert.deepEqual(await shown('MacIntel'), [
    '⌘+⌥+Shift+C',
    '⌘+Shift+G',
    '⌘+⌥+1',
    '⌘+K ⌘+S',
    'F8',
    '/cut',
  ]);
});
