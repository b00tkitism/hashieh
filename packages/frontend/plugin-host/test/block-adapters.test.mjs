import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app } from './documents-fixture.mjs';
import { Y } from './load-module.mjs';

const chartFlavour = 'org.example.test:chart';
const flavour = chartFlavour;
const fence = 'chart';
const parse = source => {
  const amount = Number(source);
  return Number.isNaN(amount)
    ? undefined
    : { flavour, text: `Chart of ${amount}`, props: { amount } };
};
const chart = {
  markdown: ({ props }) => '```chart\n' + props.amount + '\n```',
  html: ({ props, text }) =>
    `<figure onclick="alert(1)"><b>${props.amount}</b><script>alert(1)</script>` +
    `<a href="javascript:alert(1)">${text}</a><iframe src="https://example.test"></iframe></figure>`,
};

// As the host registers it.
const schema = app.defineBlockSchema({
  flavour,
  metadata: {
    version: 1,
    role: 'content',
    children: [],
    lazyDefaults: true,
    mirror: 'affine:paragraph',
  },
  props: internal => ({ amount: 0, text: internal.Text('') }),
});
/** A block whose text is only in the line around it. */
const noteFlavour = 'org.example.test:note';
const noteSchema = (flavour, frames) =>
  app.defineBlockSchema({
    flavour,
    metadata: {
      version: 1,
      role: 'content',
      children: [],
      lazyDefaults: true,
      mirror: 'affine:paragraph',
      frames,
    },
    props: internal => ({ amount: 0, text: internal.Text('') }),
  });
const boxFlavour = 'org.example.test:box';
const schemas = [
  schema,
  noteSchema(noteFlavour, ['text']),
  noteSchema(boxFlavour, ['text', 'children']),
];
app.getAFFiNEWorkspaceSchema().register(schemas);

/** AFFiNE's converters with those of one plugin. */
function converters({ flavour = chartFlavour, ...spec }) {
  const declarations = new app.Contributions();
  const lifetime = new app.Lifetime('org.example.test');
  const block = declarations.addBlock(
    { flavour, version: 1, defaults: { amount: 0 }, mount() {}, ...spec },
    { manifest: { contributes: { blockFlavours: [flavour] } }, lifetime }
  );
  const source = {
    id: 'workspace',
    titles: [],
    readFile: async () => null,
    extensions: [
      ...schemas.map(schema => app.BlockSchemaExtension(schema)),
      app.blockAdapters(block, declarations, lifetime),
    ],
  };
  const { signal } = new AbortController();
  const read = (text, format = 'markdown') =>
    app.readContent(source, { text, format, assets: [], signal });
  const write = async ({ doc }, format = 'markdown', blockIds) => {
    const content = Y.encodeStateAsUpdate(doc);
    const options = { id: 'note', content, format, blockIds, signal };
    const { data, warnings } = await app.exportNote(source, options);
    return { text: await data.text(), warnings };
  };
  return { read, write, lifetime, source };
}
const blocksOf = ({ doc }) => [...doc.getMap('blocks').values()];
const cards = (content, kind = flavour) =>
  blocksOf(content).filter(block => block.get('sys:flavour') === kind);
const lineAround = (content, card) =>
  blocksOf(content).find(block =>
    block.get('sys:children').toArray().includes(card.get('sys:id'))
  );
const file = 'before\n\n```chart\n7\n```\n\nafter\n';

/** Takes the card out of the line around it, as old versions stored it. */
function unwrap(content) {
  const blocks = content.doc.getMap('blocks');
  const [card] = cards(content);
  const id = card.get('sys:id');
  const line = lineAround(content, card);
  const note = blocksOf(content).find(
    block => block.get('sys:flavour') === 'affine:note'
  );
  const children = note.get('sys:children');
  const index = children.toArray().indexOf(line.get('sys:id'));
  children.delete(index);
  blocks.delete(line.get('sys:id'));
  children.insert(index, [id]);
}

test('a block goes into Markdown by its fence, and comes back', async () => {
  const { read, write } = converters({
    export: chart,
    import: { fence, parse },
  });
  const content = await read(file);
  const [card] = cards(content);
  assert.equal(card.get('prop:amount'), 7);
  // Clients without the plugin show the line around it.
  const line = blocksOf(content).find(
    block => block.get('prop:text')?.toString() === 'Chart of 7'
  );
  assert(line);
  const { text, warnings } = await write(content);
  assert.equal(text, file);
  assert.deepEqual(warnings, []);
  const html = (await write(content, 'html')).text;
  assert(html.includes('<b>7</b>'));
  // The text is in the export once, without the line.
  assert.equal(html.split('Chart of 7').length, 2);
  assert(!/<script|onclick|javascript:|<iframe/i.test(html));
  unwrap(content);
  assert.equal((await write(content)).text, file);
});

test('a block without a form of its own keeps its text', async () => {
  const { read, write } = converters({ import: { fence, parse } });
  const content = await read(file);
  const plain = 'before\n\nChart of 7\n\nafter\n';
  assert.equal((await write(content)).text, plain);
  // This exported nothing before.
  unwrap(content);
  assert.equal((await write(content)).text, plain);
  assert((await write(content, 'html')).text.includes('Chart of 7'));
});

test('a plugin that fails or has ended costs only its own form', async t => {
  t.mock.method(console, 'error', () => {});
  const fail = () => {
    throw new Error('broken');
  };
  const good = converters({ export: chart, import: { fence, parse } });
  const content = await good.read(file);
  assert.equal(cards(content).length, 1);
  for (const markdown of [fail, () => 5, () => '', async () => 'late']) {
    const bad = converters({
      export: { markdown, html: fail },
      import: { fence, parse: fail },
    });
    assert.match((await bad.write(content)).text, /Chart of 7/);
    assert.match((await bad.write(content, 'html')).text, /Chart of 7/);
    const kept = await bad.read(file);
    assert.equal(cards(kept).length, 0);
    assert(
      blocksOf(kept).some(block => block.get('sys:flavour') === 'affine:code')
    );
  }
  // Not this plugin's syntax after all.
  assert.equal(cards(await good.read('```chart\nx\n```\n')).length, 0);
  good.lifetime.dispose();
  assert.match((await good.write(content)).text, /Chart of 7/);
});

test('what a client without the plugin wrote around a block is exported', async () => {
  const { read, write } = converters({
    export: chart,
    import: { fence, parse },
  });
  const content = await read(file);
  const [card] = cards(content);
  const text = lineAround(content, card).get('prop:text');
  text.insert(text.length, ' - call Bob');
  assert.equal(
    (await write(content)).text,
    'before\n\nChart of 7 - call Bob\n\n```chart\n7\n```\n\nafter\n'
  );
  const html = (await write(content, 'html')).text;
  assert(html.includes('Chart of 7 - call Bob'));
  assert(html.includes('<b>7</b>'));
  // Without a form of its own, the block has its own text beside it.
  const plain = converters({ import: { fence, parse } });
  assert.equal(
    (await plain.write(content)).text,
    'before\n\nChart of 7 - call Bob\n\nChart of 7\n\nafter\n'
  );
});

test('a block that is exported alone has its text', async () => {
  const form = ({ text, props }) => `[${text}|${props.amount}]`;
  for (const flavour of [chartFlavour, noteFlavour, boxFlavour]) {
    const spec = {
      flavour,
      editableText: flavour !== chartFlavour,
      import: { fence, parse: source => ({ ...parse(source), flavour }) },
    };
    const plain = converters(spec);
    const own = converters({ ...spec, export: { markdown: form, html: form } });
    const content = await plain.read(file);
    const [card] = cards(content, flavour);
    assert(card, flavour);
    const line = lineAround(content, card);
    // Something that another client put below the same line.
    const blocks = content.doc.getMap('blocks');
    const below = new Y.Map();
    for (const [key, value] of [
      ['sys:id', 'below'],
      ['sys:flavour', 'affine:paragraph'],
      ['sys:version', 1],
      ['sys:children', new Y.Array()],
      ['prop:type', 'text'],
      ['prop:text', new Y.Text('below')],
    ]) {
      below.set(key, value);
    }
    blocks.set('below', below);
    line.get('sys:children').push(['below']);
    const ids = [card.get('sys:id')];
    // A block that holds others has them in the line.
    const more = flavour === boxFlavour ? ' below' : '';
    const words = ({ text }) => text.replace(/(?:\s|&#x20;)+/g, ' ').trim();
    assert.equal(
      words(await plain.write(content, 'markdown', ids)),
      'Chart of 7' + more,
      flavour
    );
    assert.equal(
      words(await own.write(content, 'markdown', ids)),
      '[Chart of 7|7]' + more
    );
    const html = (await own.write(content, 'html', ids)).text;
    assert(html.includes('[Chart of 7|7]'));
    const { text } = await plain.write(content, 'snapshot', ids);
    const again = await plain.read(text, 'snapshot');
    const [copy] = cards(again, flavour);
    assert.equal(copy.get('prop:amount'), 7);
    assert.equal(
      lineAround(again, copy).get('prop:text').toString(),
      'Chart of 7'
    );
    // Both, and the line only once.
    const both = await plain.write(content, 'markdown', [...ids, 'below']);
    assert.equal(words(both), 'Chart of 7 below');
  }
});

test('a view of Markdown shows the text of a block once', async t => {
  const { source, lifetime } = converters({ import: { fence, parse } });
  const el = document.createElement('div');
  const view = app.markdownView(
    el,
    file,
    {},
    {
      lifetime,
      open: async () => app.markdownReader(source),
      title: () => undefined,
      resolve: () => undefined,
      follow() {},
    }
  );
  t.after(() => view.dispose());
  const end = Date.now() + 10_000;
  while (!el.querySelector('p + p')) {
    assert(Date.now() < end, 'Timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual(
    [...el.querySelectorAll('p')].map(line => line.textContent),
    ['before', 'Chart of 7', 'after']
  );
});
