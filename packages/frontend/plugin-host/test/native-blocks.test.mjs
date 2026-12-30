import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';

const callout = 'affine:callout';
const equation = 'affine:latex';
const emoji = { type: 'emoji', unicode: '👩🏽‍🚀' };
const initial = { icon: emoji, backgroundColorName: 'yellow' };
const noteOf = doc =>
  doc.blocks().find(row => row.flavour === 'affine:note').id;
const line = text => ({ flavour: 'affine:paragraph', text });
const heading = 'نکتهٔ مهم 🪴';
const formula = 'x^2 + y^2';
const math = { flavour: equation, props: { latex: formula } };
const sample = { flavour: callout, text: heading, props: initial };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
async function setup(t, blocks = [line('Start')]) {
  const page = await openWorkspace(t, {
    hostClass: app.Host,
    manifest: {
      sdkVersion: '1.1.0',
      capabilities: ['notes.read', 'workspace.write'],
    },
  });
  const { ctx, ws } = page;
  const id = await ctx.docs.create(ws, { title: 'Math', blocks });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  return { ...page, id, doc, note: noteOf(doc) };
}

test('callout text is a visible paragraph with native styling. Equations survive a second read', async t => {
  const { ctx, ws, doc, id, note } = await setup(t, [
    {
      ...sample,
      children: [line('دو'), { flavour: 'affine:list', text: 'Three' }],
    },
    math,
  ]);
  assert(ctx.env.supports('native-blocks'));
  const box = doc.blocks().find(x => x.flavour === callout);
  const formulaBlock = doc.blocks().find(x => x.flavour === equation);
  assert.deepEqual(box.props.icon, emoji);
  assert.equal(box.props.backgroundColorName, 'yellow');
  assert.equal(box.text, '');
  assert.deepEqual(
    box.children.map(i => doc.block(i).text),
    [heading, 'دو', 'Three']
  );
  assert.equal(formulaBlock.props.latex, formula);
  let another;
  doc.transact(() => {
    another = doc.insertBlock(note, { flavour: callout });
    assert.equal(doc.block(another).children.length, 1);
    const nested = doc.insertBlock(box.children[0], math);
    assert.equal(doc.block(nested).props.latex, formula);
    doc.updateBlock(nested, { latex: 'a+b' }, doc.block(nested));
    assert.equal(doc.block(nested).props.latex, 'a+b');
    doc.updateBlock(box.id, { backgroundColorName: 'green' }, box);
    doc.updateBlock(formulaBlock.id, { latex: '\\frac{a}{b}' }, formulaBlock);
    doc.replaceText(box.children[0], 0, heading.length, 'همکاری');
  });
  const again = await ctx.docs.readBlocks(ws, id);
  const find = id => again.find(x => x.id === id);
  assert.equal(find(another).props.icon.unicode, '💡');
  assert.equal(find(box.id).props.backgroundColorName, 'green');
  assert.equal(find(formulaBlock.id).props.latex, '\\frac{a}{b}');
  assert.equal(find(box.children[0]).text, 'همکاری');
});

test('native updates compare the touched properties in the transaction, keeping unrelated edits', async t => {
  const { doc } = await setup(t, [sample, math]);
  const a = doc.blocks().find(x => x.flavour === callout);
  const b = doc.blocks().find(x => x.flavour === equation);
  const next = { type: 'emoji', unicode: '🚲' };
  doc.transact(() => {
    doc.updateBlock(a.id, { icon: next }, a);
    doc.updateBlock(a.id, { backgroundColorName: 'teal' }, a);
    doc.updateBlock(b.id, { latex: '1+1' }, b);
    assert.throws(() => doc.updateBlock(a.id, { icon: emoji }, a), stale);
    assert.throws(() => doc.updateBlock(b.id, { latex: formula }, b), stale);
    assert.throws(() => doc.updateBlock(b.id, { latex: formula }, a), stale);
    assert.throws(() => doc.updateBlock(b.id, { latex: formula }), invalid);
  });
  assert.equal(doc.block(a.id).props.backgroundColorName, 'teal');
  assert.deepEqual(doc.block(a.id).props.icon, next);
  assert.equal(doc.block(b.id).props.latex, '1+1');
});

test('invalid icons, colors, hidden text and invisible children fail before mutation', async t => {
  const { doc, note, ws, ctx } = await setup(t, [sample, math]);
  const a = doc.blocks().find(x => x.flavour === callout);
  const b = doc.blocks().find(x => x.flavour === equation);
  const before = doc.blocks();
  const cases = [
    { ...sample, props: { icon: { ...emoji, unicode: '🚲🚲' } } },
    { ...sample, props: { icon: { ...emoji, unicode: 'text' } } },
    { ...sample, props: { icon: { ...emoji, url: 'https://example.test' } } },
    { ...sample, props: { backgroundColorName: 'magenta' } },
    { ...sample, children: [math] },
    { ...sample, children: [sample] },
    { ...math, text: 'invisible' },
    { ...math, children: [line('nested')] },
    { ...math, props: { latex: 'a'.repeat(10001) } },
    { ...math, props: { latex: 55 } },
    { ...math, props: { latex: 'bad', comments: {} } },
    { ...math, props: { latex: undefined } },
  ];
  doc.transact(() => {
    for (const input of cases)
      assert.throws(() => doc.insertBlock(note, input), invalid);
    assert.throws(() => doc.insertBlock(a.id, math), invalid);
    assert.throws(() => doc.insertBlock(b.id, line('hidden')), invalid);
    assert.throws(() => doc.updateBlock(a.id, { text: 'hidden' }, a), invalid);
    assert.throws(
      () => doc.updateBlock(b.id, { latex: undefined }, b),
      invalid
    );
    assert.throws(() => doc.replaceText(a.id, 0, 0, 'hidden'), invalid);
    assert.throws(() => doc.setText(a.id, 'hidden'), invalid);
  });
  assert.deepEqual(doc.blocks(), before);
  await assert.rejects(
    ctx.docs.create(ws, {
      title: 'Invalid',
      blocks: [line('before'), ...cases.slice(4, 5)],
    }),
    invalid
  );
});
