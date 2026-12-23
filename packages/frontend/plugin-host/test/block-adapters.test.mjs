import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app } from './documents-fixture.mjs';
import { Y } from './load-module.mjs';

const flavour = 'ext:org.example.test:chart';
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
app.getAFFiNEWorkspaceSchema().register([schema]);

/** AFFiNE's converters with those of one plugin. */
function converters(spec) {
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
      app.BlockSchemaExtension(schema),
      app.blockAdapters(block, declarations, lifetime),
    ],
  };
  const { signal } = new AbortController();
  const read = (text, format = 'markdown') =>
    app.readContent(source, { text, format, assets: [], signal });
  const write = async ({ doc }, format = 'markdown') => {
    const content = Y.encodeStateAsUpdate(doc);
    const options = { id: 'note', content, format, signal };
    const { data, warnings } = await app.exportNote(source, options);
    return { text: await data.text(), warnings };
  };
  return { read, write, lifetime };
}
const blocksOf = ({ doc }) => [...doc.getMap('blocks').values()];
const cards = content =>
  blocksOf(content).filter(block => block.get('sys:flavour') === flavour);
const file = 'before\n\n```chart\n7\n```\n\nafter\n';

/** Takes the card out of the line around it, as old versions stored it. */
function unwrap(content) {
  const blocks = content.doc.getMap('blocks');
  const [card] = cards(content);
  const id = card.get('sys:id');
  const line = blocksOf(content).find(block =>
    block.get('sys:children').toArray().includes(id)
  );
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
