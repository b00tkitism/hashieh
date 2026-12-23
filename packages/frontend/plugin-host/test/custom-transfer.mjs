// Custom blocks through what can lose or double them: the drag handle, export
// and import, plain text, two devices, phones and the canvas.
//   node test/custom-transfer.mjs [--webkit]
import assert from 'node:assert/strict';

import {
  caret,
  check,
  finish,
  isWebKit,
  mod,
  settle,
  tree,
  undo,
  visible,
} from './custom-page.mjs';

const whole = ['above', 'Fallback', '  card: Fallback', 'below'];
const own = whole.slice(1, 3);

/** Drag a block with its handle to the upper or lower edge of another one. */
async function drag(page, from, to, place) {
  await page.evaluate(() => {
    window.dragged = false;
    window.addEventListener('dragstart', () => (window.dragged = true), true);
  });
  // The handle moves as the pointer does, so the first press can miss it.
  for (let i = 0; i < 5 && !(await page.evaluate(() => dragged)); i++) {
    await page.mouse.up();
    await page.mouse.move(2, 2);
    const box = await page.locator(from).first().boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 4 });
    const grabber = page.locator('.affine-drag-handle-grabber');
    await grabber.waitFor();
    await settle(page);
    const { x, y, width, height } = await grabber.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2, { steps: 2 });
    await page.mouse.down();
    await page.mouse.move(x + 20, y + height / 2, { steps: 4 });
  }
  assert(await page.evaluate(() => dragged));
  const { x, y, height } = await page.locator(to).first().boundingBox();
  const at = place === 'before' ? y + 1 : y + height - 1;
  await page.mouse.move(x + 30, at - 8, { steps: 8 });
  await page.mouse.move(x + 30, at, { steps: 4 });
  await page.mouse.up();
  await settle(page);
}

const line = (page, name) =>
  page.evaluate(
    name => `affine-paragraph[data-block-id="${window[name]}"]`,
    name
  );

if (!isWebKit) {
  await check('the drag handle moves a card with its text', async page => {
    await page.evaluate(() => openCard());
    await drag(page, '.card', await line(page, 'below'), 'after');
    assert.deepEqual(await tree(page), ['above', 'below', ...own]);
    assert.deepEqual(await visible(page), ['above', 'below', 'Fallback']);
    await page.evaluate(() => store.undo());
    assert.deepEqual(await tree(page), whole);
    await drag(page, '.card', await line(page, 'above'), 'before');
    assert.deepEqual(await tree(page), [...own, 'above', 'below']);
  });

  await check('a line dropped on a card lands beside it', async page => {
    await page.evaluate(() => openCard());
    await drag(page, await line(page, 'below'), '.card', 'before');
    assert.deepEqual(await tree(page), ['above', 'below', ...own]);
    await page.evaluate(() => store.undo());
    await drag(page, await line(page, 'above'), '.card', 'after');
    assert.deepEqual(await tree(page), [...own, 'above', 'below']);
  });
}

await check(
  'an archive keeps cards, with and without the plugin',
  async page => {
    await page.evaluate(() => openCard());
    const read = () =>
      page.evaluate(() => {
        const [model] = store.getModelsByFlavour(flavour);
        return { ...model.yBlock.toJSON(), 'sys:id': 0 };
      });
    const saved = await read();
    for (const [from, to] of [
      [true, true],
      [true, false],
      [false, true],
    ]) {
      await page.evaluate(
        async ([from, to]) => {
          const update = (window.original ??= stateOf());
          await start(from);
          await openNote({ update });
          const archive = await exportNote('zip');
          await start(to);
          await importNote(archive);
          await new Promise(resolve => setTimeout(resolve, 100));
        },
        [from, to]
      );
      const name = `${from} ${to}`;
      assert.deepEqual(await read(), saved, name);
      assert.deepEqual(
        await visible(page),
        ['above', 'Fallback', 'below'],
        name
      );
      assert.equal(await page.locator('.card').count(), to ? 1 : 0, name);
    }
  }
);

await check('text formats have the text of a card once', async page => {
  await page.evaluate(() => openCard());
  const text = await page.evaluate(async () =>
    (await exportNote('markdown')).text()
  );
  assert.deepEqual(text.split(/\s+/).filter(Boolean).slice(-3), [
    'above',
    'Fallback',
    'below',
  ]);
  if (isWebKit) {
    return;
  }
  await caret(page, 'above');
  await page.evaluate(() => selectBlock(above, card, below));
  await page.keyboard.press(`${mod}+c`);
  await settle(page);
  const copied = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const read = async type => (await item.getType(type)).text();
    return [await read('text/plain'), await read('text/html')];
  });
  assert.equal(copied[0].split('Fallback').length - 1, 1);
  const shown = await page.evaluate(html => {
    const page = new DOMParser().parseFromString(html, 'text/html');
    return page.body.textContent.split('Fallback').length - 1;
  }, copied[1]);
  assert.equal(shown, 1);
});

await check('changes of two devices to a card come together', async page => {
  await page.evaluate(() => openCard());
  const merge = (here, there) =>
    page.evaluate(
      async ([here, there]) => {
        const run = code => new Function(code)();
        const update = stateOf();
        const other = new Y.Doc();
        Y.applyUpdate(other, update);
        window.other = other.getMap('blocks');
        run(here);
        run(there);
        Y.applyUpdate(store.spaceDoc, Y.encodeStateAsUpdate(other));
        Y.applyUpdate(other, stateOf());
        await new Promise(resolve => setTimeout(resolve, 50));
        const same =
          JSON.stringify(other.toJSON()) ===
          JSON.stringify(store.spaceDoc.toJSON());
        return { tree: tree(), same };
      },
      [here, there]
    );
  // Each appends to the text and changes another field.
  let result = await merge(
    `doc.transact(() => doc.updateCustomBlock(card, { text: 'My Fallback', props: { count: 1 } }))`,
    `for (const id of [holder, card]) other.get(id).get('prop:text').insert(8, ' text');
     other.get(card).set('prop:title', 'there')`
  );
  assert.deepEqual(result, {
    same: true,
    tree: ['above', 'My Fallback text', '  card: My Fallback text', 'below'],
  });
  assert.deepEqual(await page.evaluate(() => doc.customBlock(card).props), {
    title: 'there',
    count: 1,
  });
  // One Undo takes back what this device did, and nothing of the other.
  await page.evaluate(() => store.undo());
  assert.deepEqual(await page.evaluate(() => doc.customBlock(card)), {
    flavour: await page.evaluate(() => flavour),
    text: 'Fallback text',
    props: { title: 'there', count: 0 },
  });
  assert.deepEqual(await visible(page), ['above', 'Fallback text', 'below']);
  // Deleted here while the other device writes in it.
  result = await merge(
    `doc.transact(() => doc.deleteBlock(card))`,
    `other.get(card).set('prop:count', 9)`
  );
  assert.deepEqual(result, { same: true, tree: ['above', 'below'] });
});

await check(
  'an older client sees and keeps a card that was moved',
  async page => {
    await page.evaluate(() => openCard());
    await page.evaluate(() => doc.transact(() => doc.moveBlock(card, note)));
    await page.evaluate(async () => {
      const update = stateOf();
      await start(false);
      await openNote({ update });
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    assert.deepEqual(await visible(page), ['above', 'below', 'Fallback']);
  }
);

await check(
  'a card on a phone is selected by touch and deleted',
  async page => {
    await page.setViewportSize({ width: 390, height: 780 });
    await page.evaluate(() => openCard({ scope: 'mobile-page' }));
    await page.locator('.card').click({ position: { x: 4, y: 4 } });
    await settle(page);
    assert.equal(
      await page.evaluate(() => selectedBlocks().join()),
      await page.evaluate(() => card)
    );
    const fits = await page.locator('.card').evaluate(el => {
      const { left, right } = el.getBoundingClientRect();
      return left >= 0 && right <= innerWidth;
    });
    assert(fits);
    await page.keyboard.press('Backspace');
    await settle(page);
    assert.deepEqual(await tree(page), ['above', 'below']);
    await undo(page);
    assert.deepEqual(await tree(page), whole);
  }
);

await check('a card in a note on the canvas works as in a page', async page => {
  await page.evaluate(() => openCard({ mode: 'edgeless' }));
  await page.locator('.card').waitFor();
  const { x, y } = await page.locator('.card').boundingBox();
  // The first click selects the note, the second one opens it.
  for (let i = 0; i < 3; i++) {
    await page.mouse.click(x + 4, y + 4);
    await page.waitForTimeout(600);
  }
  await settle(page);
  assert.equal(
    await page.evaluate(() => selectedBlocks().join()),
    await page.evaluate(() => card)
  );
  await page.keyboard.press('Backspace');
  await settle(page);
  assert.deepEqual(await tree(page), ['above', 'below']);
});

await finish();
