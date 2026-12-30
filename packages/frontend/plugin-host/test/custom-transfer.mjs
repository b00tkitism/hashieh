// Custom blocks through what can lose or double them: the drag handle, export
// and import, plain text, two devices, phones and the canvas.
//   node test/custom-transfer.mjs [--webkit]
import assert from 'node:assert/strict';

import {
  caret,
  check,
  drag,
  finish,
  isWebKit,
  mod,
  runTask,
  settle,
  tree,
  undo,
  visible,
} from './custom-page.mjs';

const whole = ['above', 'Fallback', '  card: Fallback', 'below'];
const own = whole.slice(1, 3);

const line = (page, name) =>
  page.evaluate(
    name => `affine-paragraph[data-block-id="${window[name]}"]`,
    name
  );

if (!isWebKit) {
  await check('the drag handle moves a card with its text', async page => {
    await runTask(page, () => openCard());
    await drag(page, '.card', await line(page, 'below'), 'after');
    assert.deepEqual(await tree(page), ['above', 'below', ...own]);
    assert.deepEqual(await visible(page), ['above', 'below', 'Fallback']);
    await page.evaluate(() => store.undo());
    assert.deepEqual(await tree(page), whole);
    await drag(page, '.card', await line(page, 'above'), 'before');
    assert.deepEqual(await tree(page), [...own, 'above', 'below']);
  });

  await check('a line dropped on a card lands beside it', async page => {
    await runTask(page, () => openCard());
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
    await runTask(page, () => openCard());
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
      await runTask(
        page,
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
  await runTask(page, () => openCard());
  const text = await runTask(page, async () =>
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
  const copied = await runTask(page, async () => {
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
  await runTask(page, () => openCard());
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
    await runTask(page, () => openCard());
    await page.evaluate(() => doc.transact(() => doc.moveBlock(card, note)));
    await runTask(page, async () => {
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
    await runTask(page, () => openCard({ scope: 'mobile-page' }));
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
  await runTask(page, () => openCard({ mode: 'edgeless' }));
  await page.locator('.card').waitFor();
  // Wait for the note mask to cover the card before the first click; clicking
  // the card before the mask sizes selects the block while editing is still
  // false, and Backspace in edgeless mode then clears selection without
  // deleting the card.
  await page.waitForFunction(() => {
    const mask = document.querySelector('.affine-note-mask');
    const cardEl = document.querySelector('.card');
    if (!mask || !cardEl) return false;
    const m = mask.getBoundingClientRect();
    const c = cardEl.getBoundingClientRect();
    return (
      m.width > 0 &&
      m.height > 0 &&
      c.left >= m.left &&
      c.top >= m.top &&
      c.right <= m.right &&
      c.bottom <= m.bottom
    );
  });
  const clickCard = async () => {
    const { x, y } = await page.locator('.card').boundingBox();
    await page.mouse.click(x + 4, y + 4);
  };
  // The first click selects the note, the second one opens it, the third
  // selects the card inside the open note.
  await clickCard();
  await page.waitForFunction(() => {
    const sel = document.querySelector('affine-edgeless-root')?.service
      ?.selection;
    return sel?.selectedIds.includes(note) && !sel.editing;
  });
  await page.waitForTimeout(600);
  await clickCard();
  await page.waitForFunction(() => {
    const sel = document.querySelector('affine-edgeless-root')?.service
      ?.selection;
    const mask = document.querySelector('.affine-note-mask');
    return (
      sel?.editing === true &&
      mask !== null &&
      getComputedStyle(mask).pointerEvents === 'none'
    );
  });
  await page.waitForTimeout(600);
  // Only an empty part of the view should suppress caret placement. Testing
  // the native default catches the race even on a lightly loaded runner.
  const defaults = await page.locator('.card').evaluate(card => {
    const allows = (target, options = {}) =>
      target.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          ...options,
        })
      );
    const image = document.createElement('img');
    image.src = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
    card.append(image);
    const canDrag = allows(image);
    image.remove();
    return [
      canDrag,
      allows(card),
      allows(card.querySelector('input')),
      allows(card.querySelector('button')),
      allows(card.querySelector('b')),
      allows(card, { shiftKey: true }),
    ];
  });
  assert.deepEqual(defaults, [true, false, true, true, true, true]);
  await clickCard();
  await page.waitForFunction(() => selectedBlocks().join() === card);
  await settle(page);
  assert(await page.evaluate(() => selectedBlocks().join() === card));
  // A prior native text selection must not be mistaken for a drag that
  // started in the card. Clicking blank padding must still select the card.
  await page
    .locator('v-line')
    .filter({ hasText: 'above', visible: true })
    .first()
    .click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+ArrowLeft');
  assert(await page.evaluate(() => !document.getSelection().isCollapsed));
  await clickCard();
  await page.waitForFunction(
    () =>
      selectedBlocks().join() === card && document.getSelection().isCollapsed
  );
  await settle(page);
  assert.equal(
    await page.evaluate(() => selectedBlocks().join()),
    await page.evaluate(() => card)
  );
  assert.equal(
    await page.evaluate(
      () =>
        document.querySelector('affine-edgeless-root')?.service?.selection
          ?.editing === true && std.event.active === true
    ),
    true
  );
  await page.keyboard.press('Backspace');
  await settle(page);
  assert.deepEqual(await tree(page), ['above', 'below']);
});

await finish();
