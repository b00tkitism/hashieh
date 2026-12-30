// Custom blocks under the real editor: keyboard, mouse, clipboard, toolbar and
// Undo. A card and the hidden paragraph above it act as one block.
//   node test/custom-native.mjs [--webkit]
import assert from 'node:assert/strict';

import {
  caret,
  check,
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
const press = async (page, ...keys) => {
  for (const key of keys) {
    await page.keyboard.press(key);
    await settle(page);
  }
};
/** Lines around an attachment with a transcript and a table. */
const openParts = page =>
  runTask(page, async () => {
    await start();
    await openNote({
      fill: (store, note) => {
        const add = (flavour, parent, text) =>
          store.addBlock(
            `affine:${flavour}`,
            text ? { text: new YText(text) } : {},
            parent
          );
        window.above = add('paragraph', note, 'above');
        window.file = add('attachment', note);
        const callout = add('callout', add('transcription', file));
        add('paragraph', callout, 'hello');
        window.table = add('database', note);
        add('paragraph', add('paragraph', table, 'row'), 'nested');
        window.below = add('paragraph', note, 'below');
      },
    });
  });
const isCardSelected = page =>
  page.evaluate(() => selectedBlocks().join() === card);

await check(
  'a card is reached from below, deleted and restored',
  async page => {
    await runTask(page, () => openCard());
    assert.deepEqual(await visible(page), ['above', 'Fallback', 'below']);
    await caret(page, 'below', 'Home');
    await press(page, 'ArrowUp');
    assert(await isCardSelected(page));
    await press(page, 'Delete');
    assert.deepEqual(await tree(page), ['above', 'below']);
    await undo(page);
    assert.deepEqual(await tree(page), whole);
    assert.deepEqual(await visible(page), ['above', 'Fallback', 'below']);
  }
);

await check('arrows go over a card in both directions', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'above');
  await press(page, 'ArrowDown');
  assert(await isCardSelected(page), 'down');
  await press(page, 'ArrowDown');
  await page.keyboard.type('x');
  await settle(page);
  assert.equal((await tree(page)).at(-1), 'xbelow');
  await press(page, 'ArrowUp');
  assert(await isCardSelected(page), 'up');
  await press(page, 'ArrowUp');
  await page.keyboard.type('y');
  await settle(page);
  assert.match((await tree(page))[0], /y/);
});

await check('Backspace below and Delete above a card select it', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'below', 'Home');
  await press(page, 'Backspace');
  assert(await isCardSelected(page), 'Backspace');
  assert.deepEqual(await tree(page), whole);
  await caret(page, 'above');
  await press(page, 'Delete');
  assert(await isCardSelected(page), 'Delete');
  assert.deepEqual(await tree(page), whole);
});

await check('Enter on a selected card starts a line below it', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'above');
  await page.evaluate(() => selectBlock(card));
  await press(page, 'Enter');
  await page.keyboard.type('next');
  await settle(page);
  assert.deepEqual(await tree(page), [...whole.slice(0, 3), 'next', 'below']);
});

await check(
  'a click selects a card, but not one in its controls',
  async page => {
    await runTask(page, () => openCard());
    await page.locator('.card').click({ position: { x: 4, y: 4 } });
    await settle(page);
    assert(await isCardSelected(page));
    assert.equal(await page.evaluate(() => shown[card].selected), true);
    assert(
      await page
        .locator('affine-ext-block affine-block-selection')
        .evaluate(el => el.checkVisibility())
    );
    await page.locator('.card input').click();
    await settle(page);
    assert.equal(await page.evaluate(() => shown[card].selected), false);
    await page.keyboard.type('!');
    assert.match(await page.locator('.card input').inputValue(), /!/);
    assert.deepEqual(await tree(page), whole);
    assert.deepEqual(await page.evaluate(() => log.map(([name]) => name)), [
      'mount',
      'update',
      'update',
    ]);
  }
);

await check(
  'selecting a card without update does not restart it',
  async page => {
    await runTask(page, () => openCard({ name: 'plain' }));
    await page.locator('.plain').click({ position: { x: 4, y: 4 } });
    await settle(page);
    assert(await isCardSelected(page));
    assert.deepEqual(await page.evaluate(() => log), [
      ['mount', await page.evaluate(() => card)],
    ]);
  }
);

await check('a line indented under a card leaves it as it is', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'below', 'Home');
  await press(page, 'Tab');
  assert.deepEqual(await tree(page), [...whole.slice(0, 3), '  below']);
  assert.deepEqual(await visible(page), ['above', 'Fallback', 'below']);
  const left = selector =>
    page.locator(selector).evaluate(el => el.getBoundingClientRect().left);
  const own = await page.evaluate(() => `[data-block-id="${below}"]`);
  assert((await left(own)) > (await left('.card')) + 10, 'indented');
  await page.evaluate(() =>
    doc.transact(() =>
      doc.updateCustomBlock(card, { ...doc.customBlock(card), text: 'New' })
    )
  );
  assert.deepEqual((await tree(page)).slice(1), [
    'New',
    '  card: New',
    '  below',
  ]);
  await page.evaluate(() => store.resetHistory());
  // Only the card goes. The line below keeps its place.
  await page.evaluate(() => selectBlock(card));
  await press(page, 'Backspace');
  assert.deepEqual(await tree(page), ['above', 'below']);
  await undo(page);
  assert.deepEqual((await tree(page)).slice(1), [
    'New',
    '  card: New',
    '  below',
  ]);
});

await check('a paragraph that the user changed stays', async page => {
  await runTask(page, () => openCard());
  await page.evaluate(() => {
    store.updateBlock(holder, { text: new YText('Mine') });
    store.resetHistory();
  });
  await settle(page);
  assert.deepEqual(await visible(page), ['above', 'Mine', 'Fallback', 'below']);
  await caret(page, 'above');
  await page.evaluate(() => selectBlock(card));
  await press(page, 'Delete');
  assert.deepEqual(await tree(page), ['above', 'Mine', 'below']);
});

// WebKit on Linux has no clipboard shortcuts for selected blocks.
if (!isWebKit) {
  await check('cut, copy and paste take the card with its text', async page => {
    await runTask(page, () => openCard());
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(card));
    await press(page, `${mod}+x`);
    assert.deepEqual(await tree(page), ['above', 'below']);
    await caret(page, 'below');
    await press(page, 'Enter', `${mod}+v`);
    const pasted = ['Fallback', '  card: Fallback'];
    assert.deepEqual((await tree(page)).filter(Boolean), [
      'above',
      'below',
      ...pasted,
    ]);
  });

  await check('a card pasted in a line with text goes below it', async page => {
    await runTask(page, () => openCard());
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(card));
    await press(page, `${mod}+c`);
    await caret(page, 'below');
    await press(page, `${mod}+v`);
    const own = ['Fallback', '  card: Fallback'];
    assert.deepEqual(await tree(page), ['above', ...own, 'below', ...own]);
  });

  await check('a selection of several blocks includes the card', async page => {
    await runTask(page, () => openCard());
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(above, card));
    await press(page, `${mod}+c`, 'Delete');
    assert.deepEqual(await tree(page), ['below']);
    await caret(page, 'below');
    await press(page, 'Enter', `${mod}+v`);
    assert.deepEqual((await tree(page)).filter(Boolean), [
      'below',
      'above',
      'Fallback',
      '  card: Fallback',
    ]);
  });
}

await check('text selected across a card is deleted with it', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'above', 'Home');
  await press(page, 'ArrowRight', 'ArrowRight');
  await page.evaluate(() => {
    std.selection.setGroup('note', [
      std.selection.create(TextSelection, {
        from: { blockId: above, index: 2, length: 3 },
        to: { blockId: below, index: 0, length: 2 },
      }),
    ]);
  });
  await settle(page);
  await press(page, 'Backspace');
  assert.deepEqual(await tree(page), ['ablow']);
  await undo(page);
  assert.deepEqual(await tree(page), whole);
});

await check('the keyboard moves a card with its text', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'above');
  await page.evaluate(() => selectBlock(card));
  await press(page, `${mod}+Alt+ArrowDown`);
  assert.deepEqual(await tree(page), [
    'above',
    'below',
    'Fallback',
    '  card: Fallback',
  ]);
  await undo(page);
  assert.deepEqual(await tree(page), whole);
});

await check(
  'a card has a toolbar with its own and native actions',
  async page => {
    await runTask(page, () => openCard());
    await page.locator('.card').click({ position: { x: 4, y: 4 } });
    await page.locator('editor-toolbar').getByLabel('flip').click();
    await page.waitForFunction(() => calls.length === 1);
    assert.deepEqual(
      await page.evaluate(() => [calls[0][0], calls[0][1].flavour]),
      ['cards.flip', await page.evaluate(() => flavour)]
    );
    const more = async name => {
      await page.evaluate(() => selectBlock());
      await page.evaluate(() => selectBlock(card));
      await page.locator('editor-toolbar').getByLabel('More menu').click();
      await page
        .locator('editor-toolbar editor-menu-action')
        .filter({ hasText: name })
        .click();
      await settle(page);
    };
    await more('mark');
    await page.waitForFunction(() => calls.length === 2);
    const button = async name => {
      await page
        .locator('editor-toolbar')
        .getByLabel(name, { exact: true })
        .click();
      await settle(page);
    };
    await page.evaluate(() => selectBlock(card));
    await button('Duplicate');
    assert.deepEqual(await tree(page), [
      'above',
      'Fallback',
      '  card: Fallback',
      ...whole.slice(1),
    ]);
    await page.evaluate(() => selectBlock(card));
    await button('Delete');
    assert.deepEqual(await tree(page), whole);
  }
);

await check('a marker appears beside a card', async page => {
  await runTask(page, () => openCard());
  await page.evaluate(() => {
    ctx.ui.registerBlockMarkers('cards.mark').set(doc.id, [card]);
  });
  await page.locator('affine-ext-block .affine-ext-marker').click();
  await page.waitForFunction(() => calls.length === 1);
});

/** Run in the page: one transaction, then the note, then one Undo. */
const step = (page, name, args = []) =>
  page.evaluate(
    async ([name, args]) => {
      const before = JSON.stringify(tree());
      store.resetHistory();
      let result;
      try {
        doc.transact(() => {
          result = doc[name](...args);
        });
      } catch (error) {
        return { code: error.code, kept: JSON.stringify(tree()) === before };
      }
      const after = tree();
      store.undo();
      const undone = JSON.stringify(tree()) === before && !store.canUndo;
      store.redo();
      return { after, undone, result };
    },
    [name, args]
  );
const ids = page =>
  page.evaluate(() => ({ note, above, below, card, holder, flavour }));

await check('a plugin inserts a block where it wants', async page => {
  await runTask(page, () => openCard());
  const { note, above, below, card, holder, flavour } = await ids(page);
  const block = { flavour, text: 'New', props: { title: 'a', count: 1 } };
  const added = ['New', '  card: New'];
  const inserted = async (at, want) => {
    const { after, undone, result } = await step(page, 'insertCustomBlock', [
      block,
      at,
    ]);
    assert.deepEqual(after, want, JSON.stringify(at));
    assert(undone, JSON.stringify(at));
    await page.evaluate(() => store.undo());
    return result;
  };
  await inserted(undefined, [...whole, ...added]);
  await inserted({ parent: note }, [...whole, ...added]);
  await inserted({ before: above }, [...added, ...whole]);
  await inserted(above, ['above', ...added, ...whole.slice(1)]);
  await inserted({ after: above }, ['above', ...added, ...whole.slice(1)]);
  // Beside another card, not inside the hidden paragraph of that card.
  await inserted(card, [...whole.slice(0, 3), ...added, 'below']);
  await inserted({ before: card }, ['above', ...added, ...whole.slice(1)]);
  await inserted({ after: holder }, [...whole.slice(0, 3), ...added, 'below']);
  await inserted({ parent: below }, [...whole, ...added.map(x => '  ' + x)]);
  // A line with text stays, an empty one goes, along with this step only.
  await inserted({ after: below, replaceEmpty: true }, [...whole, ...added]);
  await page.evaluate(() => store.updateBlock(above, { text: new YText('') }));
  await inserted({ before: above, replaceEmpty: true }, [
    ...added,
    ...whole.slice(1),
  ]);
  for (const [at, code] of [
    [{ after: 'gone' }, 'not_found'],
    [{ parent: 'gone' }, 'not_found'],
    [{ after: above, before: above }, 'invalid'],
    [{ behind: above }, 'invalid'],
  ]) {
    const result = await step(page, 'insertCustomBlock', [block, at]);
    assert.deepEqual(result, { code, kept: true });
  }
});

await check('a plugin moves and deletes its own block by ID', async page => {
  await runTask(page, () => openCard());
  const { note, above, below, card, holder, flavour } = await ids(page);
  const own = whole.slice(1, 3);
  const moved = async (args, want) => {
    const { after, undone } = await step(page, 'moveBlock', [card, ...args]);
    assert.deepEqual(after, want, JSON.stringify(args));
    if (JSON.stringify(want) !== JSON.stringify(whole)) {
      assert(undone, JSON.stringify(args));
      await page.evaluate(() => store.undo());
    }
  };
  await moved([note], ['above', 'below', ...own]);
  await moved([note, above], [...own, 'above', 'below']);
  await moved([{ after: below }], ['above', 'below', ...own]);
  await moved([{ before: above }], [...own, 'above', 'below']);
  await moved(
    [{ parent: above }],
    ['above', ...own.map(x => '  ' + x), 'below']
  );
  // Where it is already.
  for (const args of [
    [note, below],
    [{ after: above }],
    [{ before: below }],
    [holder],
  ]) {
    await moved(args, whole);
  }
  const expected = { flavour, text: 'Fallback', props: {} };
  assert.deepEqual(await step(page, 'deleteBlock', [card, { expected }]), {
    code: 'stale',
    kept: true,
  });
  expected.props = { title: 'hello', count: 0 };
  assert.deepEqual(await step(page, 'deleteBlock', [above, { expected }]), {
    code: 'invalid',
    kept: true,
  });
  const { after, undone } = await step(page, 'deleteBlock', [
    card,
    { expected },
  ]);
  assert.deepEqual(after, ['above', 'below']);
  assert(undone);
});

await check('only the card goes if its paragraph is shared', async page => {
  await runTask(page, () => openCard());
  const { note, below, card } = await ids(page);
  await page.evaluate(() => doc.transact(() => doc.moveBlock(below, holder)));
  const shared = [...whole.slice(0, 3), '  below'];
  assert.deepEqual(await tree(page), shared);
  let result = await step(page, 'moveBlock', [card, note]);
  assert.deepEqual(result.after, ['above', 'below', ...whole.slice(1, 3)]);
  assert(result.undone);
  await page.evaluate(() => store.undo());
  // Below its own neighbour.
  result = await step(page, 'moveBlock', [card, { after: below }]);
  assert.deepEqual(result.after, ['above', 'below', ...whole.slice(1, 3)]);
  await page.evaluate(() => store.undo());
  result = await step(page, 'deleteBlock', [card]);
  assert.deepEqual(result.after, ['above', 'below']);
  assert(result.undone);
});

await check('fields that a plugin cannot read can be repaired', async page => {
  await runTask(page, () => openCard());
  const { card } = await ids(page);
  const stored = () =>
    page.evaluate(() => store.getModelById(card).yBlock.get('prop:count'));
  assert.deepEqual(await page.evaluate(() => doc.readCustomBlock(card)), {
    status: 'ready',
    block: {
      flavour: await page.evaluate(() => flavour),
      text: 'Fallback',
      props: { title: 'hello', count: 0 },
    },
  });
  await page.evaluate(() => {
    store.getModelById(card).yBlock.set('prop:count', 'many');
    store.resetHistory();
  });
  await settle(page);
  const { reason, ...read } = await page.evaluate(() =>
    doc.readCustomBlock(card)
  );
  assert.match(reason, /count/);
  assert.deepEqual(read, {
    status: 'invalid',
    flavour: await page.evaluate(() => flavour),
    text: 'Fallback',
    stored: { title: 'hello', count: 'many' },
  });
  // The user still reads the text, and Settings has the reason once.
  assert.deepEqual(await visible(page), ['above', 'below']);
  assert(await page.getByText('Fallback').filter({ visible: true }).count());
  assert.equal(
    await page.evaluate(
      () =>
        entry.problems.records.filter(({ error }) => /count/.test(error)).length
    ),
    1
  );
  assert.deepEqual(
    await step(page, 'updateCustomBlock', [card, { text: 'New' }]),
    { code: 'invalid', kept: true }
  );
  assert.equal(await stored(), 'many');
  const repaired = await step(page, 'updateCustomBlock', [
    card,
    { text: 'New' },
    { replaceInvalid: true },
  ]);
  assert.deepEqual(repaired.after.slice(1, 3), ['New', '  card: New']);
  assert(repaired.undone);
  assert.equal(await stored(), 0);
  assert.deepEqual(await page.evaluate(() => doc.customBlock(card).props), {
    title: 'hello',
    count: 0,
  });
  await page.locator('.card').waitFor();
  await page.evaluate(() => store.undo());
  assert.equal(await stored(), 'many');
});

await check('a patch leaves the other fields alone', async page => {
  await runTask(page, () => openCard());
  const { card } = await ids(page);
  await page.evaluate(() =>
    doc.transact(() => {
      doc.updateCustomBlock(card, { props: { count: 4 } });
      doc.updateCustomBlock(card, { props: { title: 'b' } });
      const expected = doc.customBlock(card);
      doc.updateCustomBlock(card, { text: 'New' }, { expected });
    })
  );
  assert.deepEqual(await page.evaluate(() => doc.customBlock(card)), {
    flavour: await page.evaluate(() => flavour),
    text: 'New',
    props: { title: 'b', count: 4 },
  });
});

await check(
  'a view that fails is reported and can be tried again',
  async page => {
    await runTask(page, async () => {
      window.broken = true;
      await openCard({ name: 'fragile' });
    });
    const failures = () =>
      page.evaluate(
        () =>
          entry.problems.records.filter(({ error }) => /Broken/.test(error))
            .length
      );
    const retry = page.locator('affine-ext-mount').getByText('Retry');
    assert.equal(await failures(), 1);
    assert(await page.getByText('Fallback').filter({ visible: true }).count());
    // Selecting the block is not another try, pressing the button is.
    await page.evaluate(() => selectBlock(card));
    await settle(page);
    assert.equal(await failures(), 1);
    await retry.click();
    assert.equal(await failures(), 2);
    await page.evaluate(() => (window.broken = false));
    await retry.click();
    await page.locator('.fragile').waitFor();
    assert.equal(await retry.count(), 0);
  }
);

await check(
  'without the plugin the text stays and can be edited',
  async page => {
    await runTask(page, () => openCard());
    await runTask(page, async () => {
      const update = stateOf();
      await start(false);
      await openNote({ update });
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    assert.deepEqual(await visible(page), ['above', 'Fallback', 'below']);
    await caret(page, 'Fallback');
    await page.keyboard.type(' text');
    await settle(page);
    await runTask(page, async () => {
      const update = stateOf();
      window.changed = store.getBlock(card);
      await start();
      await openNote({ update });
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    // The user changed the paragraph, so it is not a mere copy any more.
    assert.deepEqual(await visible(page), [
      'above',
      'Fallback text',
      'Fallback',
      'below',
    ]);
  }
);

await check('a linked note takes only what is selected', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'below', 'Home');
  await press(page, 'Tab');
  const before = await tree(page);
  await page.evaluate(() => {
    store.resetHistory();
    selectBlock(card);
  });
  await press(page, `${mod}+Shift+l`);
  await page.waitForFunction(() => collection.docs.size === 2);
  await settle(page);
  assert.deepEqual(await tree(page), ['above', 'embed-linked-doc: ', 'below']);
  const inside = await page.evaluate(() => {
    const linked = [...collection.docs.values()].find(
      ({ id }) => id !== 'note'
    );
    return linked
      .getStore()
      .getAllModels()
      .map(({ flavour }) => flavour)
      .sort();
  });
  assert.deepEqual(inside, [
    'affine:note',
    'affine:page',
    'affine:paragraph',
    'affine:surface',
    'org.example.cards:card',
  ]);
  await undo(page);
  assert.deepEqual(await tree(page), before);

  // A native line takes the lines below it along.
  await page.evaluate(() => {
    doc.transact(() => {
      const kid = { flavour: 'affine:paragraph', text: 'kid' };
      doc.insertBlock(above, kid);
    });
    selectBlock(above);
  });
  await press(page, `${mod}+Shift+l`);
  await page.waitForFunction(() => collection.docs.size === 3);
  await settle(page);
  assert.deepEqual(await tree(page), [
    'embed-linked-doc: ',
    ...before.slice(1),
  ]);
  const texts = await page.evaluate(() =>
    [...collection.docs.values()]
      .at(-1)
      .getStore()
      .getModelsByFlavour('affine:paragraph')
      .map(({ text }) => text.toString())
  );
  assert.deepEqual(texts.sort(), ['above', 'kid']);
});

const linkedTree = async (page, size) => {
  await page.waitForFunction(size => collection.docs.size === size, size);
  await settle(page);
  return page.evaluate(() => {
    const linked = [...collection.docs.values()].at(-1).getStore();
    const show = (model, depth) =>
      model.children.flatMap(child => [
        '  '.repeat(depth) +
          `${child.flavour.split(':')[1]}: ` +
          (child.yBlock.get('prop:text')?.toString() ?? ''),
        ...show(child, depth + 1),
      ]);
    return show(linked.getModelsByFlavour('affine:note')[0], 0);
  });
};

await check('a linked note keeps the order of the lines', async page => {
  const linked = [
    'paragraph: above',
    'paragraph: Fallback',
    '  card: Fallback',
    'paragraph: below',
  ];
  await runTask(page, () => openCard());
  await caret(page, 'above');
  await page.evaluate(() => selectBlock(above, card, below));
  await press(page, `${mod}+Shift+l`);
  assert.deepEqual(await linkedTree(page, 2), linked);
  assert.deepEqual(await tree(page), ['embed-linked-doc: ']);
  await undo(page);
  assert.deepEqual(await tree(page), whole);

  // The same with text that is selected, and with native lines.
  await page.evaluate(() => {
    doc.transact(() =>
      doc.insertBlock(above, { flavour: 'affine:paragraph', text: 'kid' })
    );
    std.selection.setGroup('note', [
      std.selection.create(TextSelection, {
        from: { blockId: above, index: 0, length: 5 },
        to: { blockId: below, index: 0, length: 5 },
      }),
    ]);
  });
  await page.getByLabel('Create Linked Doc').click();
  assert.deepEqual(await linkedTree(page, 3), [
    linked[0],
    '  paragraph: kid',
    ...linked.slice(1),
  ]);
});

await check(
  'a linked note takes the parts of a selected block along',
  async page => {
    await openParts(page);
    const attached = [
      'attachment: ',
      '  transcription: ',
      '    callout: ',
      '      paragraph: hello',
    ];
    const before = await tree(page);
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(file));
    await press(page, `${mod}+Shift+l`);
    assert.deepEqual(await linkedTree(page, 2), attached);
    const after = await tree(page);
    assert.deepEqual(after.slice(0, 3), [
      'above',
      'embed-linked-doc: ',
      'database: ',
    ]);
    assert.equal(after.length, before.length - 3);
    await undo(page);
    assert.deepEqual(await tree(page), before);

    // The rows of a table are its lines, also those nested in a row.
    await page.evaluate(() => selectBlock(table));
    await press(page, `${mod}+Shift+l`);
    assert.deepEqual(await linkedTree(page, 3), [
      'database: ',
      '  paragraph: row',
      '    paragraph: nested',
    ]);
    assert.deepEqual(await tree(page), [
      ...before.slice(0, 5),
      'embed-linked-doc: ',
      'below',
    ]);

    // An export of the note can be imported again.
    await page.evaluate(() => selectBlock(file));
    await press(page, `${mod}+Shift+l`);
    await linkedTree(page, 4);
    await runTask(page, async () => importNote(await exportNote('zip')));
    assert.deepEqual(await tree(page), [
      'above',
      'embed-linked-doc: ',
      'embed-linked-doc: ',
      'below',
    ]);
  }
);

await check(
  'text selected across an attachment is deleted with its transcript',
  async page => {
    await openParts(page);
    await page.evaluate(() => {
      store.deleteBlock(table);
      store.resetHistory();
    });
    const before = await tree(page);
    await caret(page, 'above');
    await page.evaluate(() =>
      std.selection.setGroup('note', [
        std.selection.create(TextSelection, {
          from: { blockId: above, index: 2, length: 3 },
          to: { blockId: below, index: 0, length: 2 },
        }),
      ])
    );
    await settle(page);
    await press(page, 'Backspace');
    assert.deepEqual(await tree(page), ['ablow']);
    await undo(page);
    assert.deepEqual(await tree(page), before);
  }
);

/** Select text from inside the line `above` to inside the line `below`. */
const selectAcross = page =>
  page.evaluate(() =>
    std.selection.setGroup('note', [
      std.selection.create(TextSelection, {
        from: { blockId: above, index: 2, length: 3 },
        to: { blockId: below, index: 0, length: 2 },
      }),
    ])
  );
/**
 * The line `above` with a block that fits only in a paragraph, and with other
 * lines or a divider beside it.
 */
const openBadge = (page, parts = ['badge'], text = 'above', isRawShown) =>
  runTask(
    page,
    async ([parts, text, isRawShown]) => {
      await start();
      await openNote({
        isRawShown,
        fill: (store, note) => {
          const line = (text, id = note) =>
            store.addBlock('affine:paragraph', { text: new YText(text) }, id);
          window.above = line(text);
          for (const part of parts) {
            if (part === 'badge') {
              window.badge = store.addBlock('ext.raw:badge', {}, above);
            } else if (part === 'divider') {
              store.addBlock('affine:divider', {}, above);
            } else line(part, above);
          }
          window.below = line('below');
        },
      });
    },
    [parts, text, isRawShown]
  );
/** Go up from the line `below` to the block above it, and `more` lines down. */
const selectAbove = async (page, flavour, more) => {
  await caret(page, 'below', 'Home');
  await press(
    page,
    'ArrowUp',
    ...Array.from({ length: more }, () => 'Shift+ArrowDown')
  );
  assert.deepEqual(
    await page.evaluate(() =>
      selectedBlocks().map(id => store.getModelById(id).flavour)
    ),
    [flavour, ...Array.from({ length: more }, () => 'affine:paragraph')]
  );
};
/** A block with an item that fits only in it, and the lines around it. */
const openShelf = page =>
  runTask(page, async () => {
    await start();
    await openNote({
      isRawShown: true,
      fill: (store, note) => {
        const add = (flavour, parent, text) =>
          store.addBlock(
            flavour,
            text ? { text: new YText(text) } : {},
            parent
          );
        window.above = add('affine:paragraph', note, 'above');
        window.item = add('ext.raw:item', add('ext.raw:shelf', note));
        window.below = add('affine:paragraph', note, 'below');
        add('affine:paragraph', note, 'end');
      },
    });
  });
/** The messages that the user got since the last call. */
const toasts = page => page.evaluate(() => window.toasts.splice(0));
const leftOut = 'Some blocks cannot be added here and were left out.';

const attached = [
  'attachment: ',
  '  transcription: ',
  '    callout: ',
  '      hello',
];

if (!isWebKit) {
  await check('a cut attachment comes back with its transcript', async page => {
    await openParts(page);
    const before = await tree(page);
    await caret(page, 'above');
    await selectAcross(page);
    await settle(page);
    await press(page, `${mod}+x`);
    assert.deepEqual(await tree(page), ['ablow']);
    await press(page, `${mod}+v`);
    assert.deepEqual(await tree(page), before);

    for (const [cut, name] of [
      [true, 'file'],
      [true, 'table'],
      [false, 'file'],
    ]) {
      await openParts(page);
      const all = await tree(page);
      const part =
        name === 'file' ? attached : ['database: ', '  row', '    nested'];
      const rest = all.filter(line => !part.includes(line));
      await caret(page, 'above');
      await page.evaluate(name => selectBlock(window[name]), name);
      await press(page, `${mod}+${cut ? 'x' : 'c'}`);
      if (cut) assert.deepEqual(await tree(page), rest);
      await caret(page, 'below');
      await press(page, 'Enter', `${mod}+v`);
      const lines = cut ? rest : all;
      const pasted = (await tree(page)).filter(Boolean);
      assert.deepEqual(pasted, [...lines, ...part], name);
    }
  });

  await check('a copied word leaves the parts of its line', async page => {
    await openBadge(page);
    await caret(page, 'above');
    await page.evaluate(() =>
      std.selection.setGroup('note', [
        std.selection.create(TextSelection, {
          from: { blockId: above, index: 0, length: 2 },
          to: null,
        }),
      ])
    );
    await settle(page);
    await press(page, `${mod}+c`);
    await caret(page, 'below');
    await press(page, `${mod}+v`);
    assert.deepEqual(await tree(page), ['above', '  badge: ', 'belowab']);

    // At a caret, the whole line is copied.
    await openBadge(page);
    await caret(page, 'above');
    await press(page, `${mod}+c`);
    await caret(page, 'below');
    await press(page, `${mod}+v`);
    assert.deepEqual(await tree(page), [
      'above',
      '  badge: ',
      'belowabove',
      '  badge: ',
    ]);
  });

  await check('a pasted line brings what fits only in a line', async page => {
    const show = part => (/badge|divider/.test(part) ? `${part}: ` : part);
    for (const parts of [
      ['badge'],
      ['badge', 'kid'],
      ['kid', 'badge'],
      ['badge', 'kid', 'badge', 'last'],
    ]) {
      const nested = parts.map(part => `  ${show(part)}`);
      for (const key of ['x', 'c']) {
        for (const isNew of [true, false]) {
          await openBadge(page, parts);
          await caret(page, 'below');
          await page.evaluate(() => selectBlock(above));
          await press(page, `${mod}+${key}`);
          await caret(page, 'below');
          if (isNew) await press(page, 'Enter');
          await press(page, `${mod}+v`);
          assert.deepEqual(
            await tree(page),
            [
              ...(key === 'c' ? ['above', ...nested] : []),
              ...(isNew ? ['below', 'above'] : ['belowabove']),
              ...nested,
            ],
            `${parts} ${key} ${isNew}`
          );
        }
      }
    }

    // A list does not accept the block either, so the empty line stays.
    await openBadge(page, ['kid', 'badge']);
    await caret(page, 'below', 'Home');
    await page.keyboard.type('- ');
    await settle(page);
    await page.evaluate(() => selectBlock(above));
    await press(page, `${mod}+x`);
    await caret(page, 'below');
    await press(page, `${mod}+v`);
    const inList = ['list: belowabove', '  kid', '', '  badge: '];
    assert.deepEqual(await tree(page), inList);

    // A callout accepts only lines, which can have other blocks in them.
    await openBadge(page, ['divider', 'kid']);
    await page.evaluate(() => {
      const callout = store.addBlock('affine:callout', {}, note);
      store.moveBlocks(
        [store.getModelById(below)],
        store.getModelById(callout)
      );
      selectBlock(above);
    });
    await settle(page);
    await press(page, `${mod}+x`);
    await caret(page, 'below');
    await press(page, `${mod}+v`);
    assert.deepEqual(await tree(page), [
      'callout: ',
      '  belowabove',
      '    divider: ',
      '    kid',
    ]);
  });

  await check('a block that fits only in a line comes alone', async page => {
    for (const key of ['x', 'c']) {
      for (const more of [0, 1]) {
        const stays = [
          'above',
          ...(key === 'c' ? ['  badge: '] : []),
          ...(key === 'c' || !more ? ['below'] : []),
        ];
        const lines = more ? ['below'] : [];
        // Below a line with text, instead of an empty line, and in a list.
        for (const [typed, pasted] of [
          ['end', ['end', '', '  badge: ', ...lines]],
          ['', ['', '  badge: ', ...lines]],
          ['- end', ['list: end', '', '  badge: ', ...lines]],
        ]) {
          await openBadge(page, ['badge'], 'above', true);
          await selectAbove(page, 'ext.raw:badge', more);
          await press(page, `${mod}+${key}`);
          await page.evaluate(() => {
            store.addBlock('affine:paragraph', { text: new YText('x') }, note);
          });
          await settle(page);
          await caret(page, 'x');
          await press(page, 'Backspace');
          await page.keyboard.type(typed);
          await settle(page);
          await press(page, `${mod}+v`);
          assert.deepEqual(
            await tree(page),
            [...stays, ...pasted],
            `${key} ${more} ${typed}`
          );
        }
      }
    }

    // Blocks beside each other share the line, also in the place of a block.
    await openBadge(page, ['badge', 'badge'], 'above', true);
    await caret(page, 'below');
    await page.evaluate(() =>
      selectBlock(...store.getModelById(above).children.map(({ id }) => id))
    );
    await press(page, `${mod}+x`);
    await page.evaluate(() => selectBlock(below));
    await press(page, `${mod}+v`);
    assert.deepEqual(await tree(page), ['above', '', '  badge: ', '  badge: ']);

    // A callout takes only lines. A native block comes in one too.
    await openBadge(page, ['divider']);
    await page.evaluate(() => {
      const callout = store.addBlock('affine:callout', {}, note);
      store.moveBlocks(
        [store.getModelById(below)],
        store.getModelById(callout)
      );
      selectBlock(store.getModelById(above).children[0].id);
    });
    await settle(page);
    await press(page, `${mod}+x`);
    await caret(page, 'below');
    await press(page, `${mod}+v`);
    assert.deepEqual(await tree(page), [
      'above',
      'callout: ',
      '  below',
      '  ',
      '    divider: ',
    ]);
  });

  await check('lines come without a block that fits nowhere', async page => {
    // The blocks to cut, where they are pasted, and the note after that.
    for (const [cut, to, pasted] of [
      [['item', 'below'], 'end', ['above', 'shelf: ', 'end', 'below']],
      [['above', 'item'], 'end', ['shelf: ', 'below', 'endabove']],
      [['item'], 'end', ['above', 'shelf: ', 'below', 'end']],
      [['item'], '', ['above', 'shelf: ', 'below', '']],
    ]) {
      const about = `${cut} to '${to}'`;
      await openShelf(page);
      await caret(page, 'end');
      if (!to) {
        await press(page, ...Array.from('end', () => 'Backspace'));
        await caret(page, 'above');
      }
      const before = await tree(page);
      await page.evaluate(cut => {
        store.captureSync();
        selectBlock(...cut.map(name => window[name]));
      }, cut);
      await press(page, `${mod}+x`);
      assert.deepEqual(await toasts(page), [], about);
      if (to) await caret(page, to);
      else {
        await page.evaluate(() => {
          const { id } = store.getModelById(note).children.at(-1);
          std.selection.setGroup('note', [
            std.selection.create(TextSelection, {
              from: { blockId: id, index: 0, length: 0 },
              to: null,
            }),
          ]);
        });
        await settle(page);
      }
      await press(page, `${mod}+v`);
      assert.deepEqual(await tree(page), pasted, about);
      assert.deepEqual(await toasts(page), [leftOut], about);
      // The caret is behind what came.
      await page.keyboard.type('x');
      await settle(page);
      assert.equal((await tree(page)).at(-1), `${pasted.at(-1)}x`, about);
      for (let i = 0; i < 4 && (await tree(page)).length < 5; i++) {
        await undo(page);
      }
      assert.deepEqual(await tree(page), before, about);
    }
  });

  await check('a cut item comes back in a block of its plugin', async page => {
    for (const more of [[], ['below']]) {
      await openShelf(page);
      await caret(page, 'above');
      await page.evaluate(more => {
        window.other = store.addBlock(
          'ext.raw:item',
          {},
          store.getParent(item).id
        );
        selectBlock(item, ...more.map(name => window[name]));
      }, more);
      await press(page, `${mod}+x`);
      await page.evaluate(() => selectBlock(other));
      await press(page, `${mod}+v`);
      const left = more.length ? [] : ['below'];
      assert.deepEqual(await tree(page), [
        'above',
        'shelf: ',
        '  item: ',
        '  item: ',
        ...left,
        'end',
      ]);
      // The shelf takes no line.
      assert.deepEqual(await toasts(page), more.length ? [leftOut] : []);
    }
  });

  await check(
    'a copy of several blocks says what it leaves out',
    async page => {
      await openShelf(page);
      await caret(page, 'above');
      await page.evaluate(() => {
        selectBlock(item, below);
        const models = [item, below].map(id => store.getModelById(id));
        std.command.exec(duplicate, { selectedModels: models });
      });
      await settle(page);
      assert.deepEqual(await tree(page), [
        'above',
        'shelf: ',
        '  item: ',
        'below',
        'below',
        'end',
      ]);
      assert.deepEqual(await toasts(page), [leftOut]);
    }
  );

  await check('a table that a callout refuses comes as text', async page => {
    for (const more of [false, true]) {
      await openParts(page);
      await caret(page, 'below');
      await page.evaluate(more => {
        const callout = store.addBlock('affine:callout', {}, note);
        window.inner = store.addBlock(
          'affine:paragraph',
          { text: new YText('inner') },
          callout
        );
        selectBlock(table, ...(more ? [below] : []));
      }, more);
      await settle(page);
      await press(page, `${mod}+c`);
      await caret(page, 'inner');
      await press(page, `${mod}+v`);
      // The line of a row has its text. Beside other lines, the user is told.
      assert.deepEqual(
        (await tree(page)).slice(-3),
        more
          ? ['callout: ', '  inner', '  below']
          : ['callout: ', '  innerrow', '  nested']
      );
      assert.deepEqual(await toasts(page), more ? [leftOut] : []);
    }
  });

  await check('a paste with a refused table keeps the text', async page => {
    const web = '<table><tr><td>cell</td></tr></table>';
    const list = `<p>below</p><ul><li>item${web}</li></ul>`;
    for (const parent of ['callout', 'paragraph', 'note']) {
      const isNote = parent === 'note';
      for (const [html, range, pasted] of [
        // The copied lines and table, the web page, or a table in its list.
        ['', [14, 0], ['old words KEEPbelow^']],
        ['', [3, 0], ['oldbelow^ words KEEP']],
        ['', [0, 9], ['below^ KEEP']],
        [`<p>below</p>${web}`, [0, 9], ['below^ KEEP']],
        [list, [0, 9], ['below', 'list: item^ KEEP']],
      ]) {
        // A note takes the table. Only the one in the list needs a new place.
        if (isNote && html !== list) continue;
        const about = `${parent} ${html} ${range}`;
        await openParts(page);
        await caret(page, 'below');
        await page.evaluate(parent => {
          window.last = store.addBlock('affine:database', {}, note);
          window.inner = store.addBlock(
            'affine:paragraph',
            { text: new YText('old words KEEP') },
            parent === 'note'
              ? note
              : store.addBlock(`affine:${parent}`, {}, note)
          );
          selectBlock(below, last);
        }, parent);
        await settle(page);
        if (!html) await press(page, `${mod}+c`);
        await caret(page, 'old words');
        await page.evaluate(([index, length]) => {
          const from = { blockId: inner, index, length };
          std.selection.setGroup('note', [
            std.selection.create(TextSelection, { from, to: null }),
          ]);
        }, range);
        await settle(page);
        const before = await tree(page);
        if (html) {
          await page.evaluate(html => {
            const clipboardData = new DataTransfer();
            clipboardData.setData('text/html', html);
            clipboardData.setData('text/plain', 'below\ncell');
            document.activeElement.dispatchEvent(
              new ClipboardEvent('paste', {
                clipboardData,
                bubbles: true,
                cancelable: true,
              })
            );
          }, html);
          await settle(page);
        } else {
          await press(page, `${mod}+v`);
        }
        assert.deepEqual(await toasts(page), isNote ? [] : [leftOut], about);
        await page.keyboard.type('^');
        await settle(page);
        assert.deepEqual(
          await tree(page),
          [
            ...before.slice(0, -1),
            ...pasted.map(line => (isNote ? line : `  ${line}`)),
            ...(isNote ? ['table: '] : []),
          ],
          about
        );
        for (let i = 0; i < 3; i++) {
          if (`${await tree(page)}` !== `${before}`) await undo(page);
        }
        assert.deepEqual(await tree(page), before, about);
      }
    }
  });
}

await check('a linked note takes a block without its line', async page => {
  // The toolbar has the button only for several blocks.
  for (const [more, isShortcut] of [
    [0, true],
    [1, true],
    [1, false],
  ]) {
    await openBadge(page, ['kid', 'badge'], 'above', true);
    const before = await tree(page);
    await selectAbove(page, 'ext.raw:badge', more);
    if (isShortcut) await press(page, `${mod}+Shift+l`);
    else await page.getByLabel('Create Linked Doc').click();
    assert.deepEqual(await linkedTree(page, 2), [
      'paragraph: ',
      '  badge: ',
      ...(more ? ['paragraph: below'] : []),
    ]);
    assert.deepEqual(await tree(page), [
      'above',
      '  kid',
      '  embed-linked-doc: ',
      ...(more ? [] : ['below']),
    ]);
    await page.evaluate(() => store.undo());
    await settle(page);
    assert.deepEqual(await tree(page), before);
  }
});

await check('a linked note leaves a block that it cannot have', async page => {
  await openShelf(page);
  await caret(page, 'above');
  await page.evaluate(() => selectBlock(item, below));
  await press(page, `${mod}+Shift+l`);
  assert.deepEqual(await linkedTree(page, 2), ['paragraph: below']);
  assert.deepEqual(await tree(page), [
    'above',
    'shelf: ',
    '  item: ',
    'embed-linked-doc: ',
    'end',
  ]);

  // Nothing is left for a new note.
  const before = await tree(page);
  await page.evaluate(() => selectBlock(item));
  await press(page, `${mod}+Shift+l`);
  assert.deepEqual(await tree(page), before);
  assert.equal(await page.evaluate(() => collection.docs.size), 2);
});

await check('a linked note takes whole lines of selected text', async page => {
  for (const [from, to, rest] of [
    [[2, 3], [0, 2], []],
    [[0, 5], undefined, ['below']],
    [[1, 2], undefined, ['below']],
  ]) {
    await openBadge(page);
    const before = await tree(page);
    await caret(page, 'above');
    await page.evaluate(
      ([from, to]) => {
        const at = (blockId, [index, length]) => ({ blockId, index, length });
        std.selection.setGroup('note', [
          std.selection.create(TextSelection, {
            from: at(above, from),
            to: to ? at(below, to) : null,
          }),
        ]);
      },
      [from, to]
    );
    await page.getByLabel('Create Linked Doc').click();
    assert.deepEqual(await linkedTree(page, 2), [
      'paragraph: above',
      '  badge: ',
      ...(to ? ['paragraph: below'] : []),
    ]);
    assert.deepEqual(await tree(page), ['embed-linked-doc: ', ...rest]);
    // The button took the focus from the editor.
    await page.evaluate(() => store.undo());
    await settle(page);
    assert.deepEqual(await tree(page), before);
  }
});

await check('the first line goes into the title only once', async page => {
  const titleOf = () => page.evaluate(() => store.root.props.title.toString());
  for (const text of ['above', '']) {
    await openBadge(page, ['badge', 'kid'], text);
    const before = await tree(page);
    await caret(page, 'kid');
    await page.evaluate(() =>
      std.selection.setGroup('note', [
        std.selection.create(TextSelection, {
          from: { blockId: above, index: 0, length: 0 },
          to: null,
        }),
      ])
    );
    await settle(page);
    await press(page, 'Backspace');
    // The note does not accept the block, so the next line has it.
    const after = ['kid', 'below', '  badge: '];
    assert.deepEqual(await tree(page), after);
    assert.equal(await titleOf(), `Title${text}`);
    await page.evaluate(() => store.undo());
    await settle(page);
    assert.deepEqual(await tree(page), before);
    assert.equal(await titleOf(), 'Title');
  }
});

await check('code leaves what is nested in its line', async page => {
  await openBadge(page, ['badge', 'kid', 'divider']);
  const before = await tree(page);
  await caret(page, 'above');
  await press(page, `${mod}+Alt+c`);
  assert.deepEqual(await tree(page), [
    'code: above',
    '',
    '  badge: ',
    'kid',
    'divider: ',
    'below',
  ]);
  await undo(page);
  assert.deepEqual(await tree(page), before);

  await runTask(page, () => openCard());
  await page.evaluate(() => {
    store.moveBlocks([store.getModelById(card)], store.getModelById(above));
    store.resetHistory();
  });
  await caret(page, 'above');
  await press(page, `${mod}+Alt+c`);
  assert.deepEqual(await tree(page), ['code: above', ...whole.slice(1)]);
});

await check(
  'Duplicate copies an attachment with its transcript',
  async page => {
    await openParts(page);
    const before = await tree(page);
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(file));
    const toolbar = page.locator('affine-toolbar-widget editor-toolbar');
    await toolbar.getByLabel('More', { exact: true }).click();
    await toolbar.getByText('Duplicate', { exact: true }).click();
    await settle(page);
    assert.deepEqual(await tree(page), [
      'above',
      ...attached,
      ...attached,
      ...before.slice(5),
    ]);
    assert.equal(
      await page.evaluate(() => new Set(store.getAllModels()).size),
      await page.evaluate(() => store.spaceDoc.getMap('blocks').size)
    );
    await undo(page);
    assert.deepEqual(await tree(page), before);
  }
);

await check('a line that changes its type keeps what is in it', async page => {
  for (const how of ['shortcut', '- ', '1. ']) {
    await openBadge(page);
    const before = await tree(page);
    await caret(page, 'above', 'Home');
    if (how === 'shortcut') await press(page, `${mod}+Alt+8`);
    else {
      await page.keyboard.type(how);
      await settle(page);
    }
    // A list does not accept the block, so an empty line has it.
    const after = ['list: above', '', '  badge: ', 'below'];
    assert.deepEqual(await tree(page), after, how);
    assert(await page.evaluate(() => !!store.getModelById(badge)));
    if (how === 'shortcut') {
      await undo(page);
      assert.deepEqual(await tree(page), before);
      await page.evaluate(() => store.redo());
      await settle(page);
      assert.deepEqual(await tree(page), after);
    }
    // An export of the note can be imported again.
    await runTask(page, async () => importNote(await exportNote('zip')));
    assert.deepEqual(await tree(page), after, how);
  }
});

await check('a linked note leaves a link in a callout', async page => {
  for (const button of [false, true]) {
    await runTask(page, async () => {
      await start();
      await openNote({
        fill: (store, note) => {
          const line = (parent, text) =>
            store.addBlock(
              'affine:paragraph',
              { text: new YText(text) },
              parent
            );
          window.above = line(note, 'above');
          const callout = store.addBlock('affine:callout', {}, note);
          window.inner = line(callout, 'inner');
          line(inner, 'inner2');
          window.last = line(callout, 'last');
        },
      });
    });
    const before = await tree(page);
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(inner));
    if (button) await page.getByLabel('Create Linked Doc').click();
    else await press(page, `${mod}+Shift+l`);
    assert.deepEqual(await linkedTree(page, 2), [
      'paragraph: inner',
      '  paragraph: inner2',
    ]);
    assert.deepEqual(await tree(page), ['above', 'callout: ', '   ', '  last']);
    const [link, id] = await page.evaluate(() => {
      const [callout] = store.getModelsByFlavour('affine:callout');
      return [
        callout.children[0].text.toDelta(),
        [...collection.docs.keys()].at(-1),
      ];
    });
    assert.deepEqual(link, [
      {
        insert: ' ',
        attributes: { reference: { type: 'LinkedPage', pageId: id } },
      },
    ]);
    assert.equal(await page.locator('affine-reference').count(), 1);
    await undo(page);
    assert.deepEqual(await tree(page), before);
  }
});

await check('a card becomes code without the lines below it', async page => {
  await runTask(page, () => openCard());
  await caret(page, 'below', 'Home');
  await press(page, 'Tab');
  await page.evaluate(() => selectBlock(card));
  await press(page, `${mod}+Alt+c`);
  assert.deepEqual(await tree(page), ['above', 'code: Fallback', 'below']);
  await undo(page);
  assert.deepEqual(await tree(page), [...whole.slice(0, 3), '  below']);
});

await check('a card goes back out with Shift+Tab', async page => {
  for (const back of ['Shift+Tab', `${mod}+Backspace`]) {
    await runTask(page, () => openCard());
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(card));
    await press(page, back);
    assert.deepEqual(await tree(page), whole);
    await press(page, 'Tab');
    assert.deepEqual(await tree(page), [
      'above',
      '  Fallback',
      '    card: Fallback',
      'below',
    ]);
    await press(page, back);
    assert.deepEqual(await tree(page), whole, back);
  }
  // As with any line, those after it stay below it at their level.
  await page.evaluate(() => {
    const [, holder] = store.getModelById(note).children;
    store.moveBlocks(
      [holder, store.getModelById(below)],
      store.getModelById(above)
    );
    selectBlock(card);
  });
  await press(page, 'Shift+Tab');
  assert.deepEqual(await tree(page), [...whole.slice(0, 3), '  below']);
});

await check('nothing lands between a card and its text', async page => {
  await runTask(page, () => openCard());
  const insert = before =>
    page.evaluate(before => {
      const parent = doc.parent(card);
      doc.transact(() =>
        doc.insertBlock(
          parent,
          { flavour: 'affine:paragraph', text: 'new' },
          before ? card : undefined
        )
      );
      return tree();
    }, before);
  const above = ['above', 'new', 'Fallback', '  card: Fallback'];
  assert.deepEqual(await insert(true), [...above, 'below']);
  assert.deepEqual(await insert(false), [...above, '  new', 'below']);
  await page.evaluate(() =>
    doc.transact(() => {
      doc.moveBlock(below, doc.parent(card), card);
      doc.updateCustomBlock(card, { text: 'Changed' });
    })
  );
  await settle(page);
  assert.deepEqual(await visible(page), [
    'above',
    'new',
    'below',
    'Changed',
    'new',
  ]);
  // The editor itself adds a line too.
  await caret(page, 'above');
  await page.evaluate(() => selectBlock(card));
  await page.keyboard.press(`${mod}+Alt+d`);
  await settle(page);
  assert.deepEqual(await tree(page), [
    'above',
    'new',
    'below',
    'Changed',
    '  card: Changed',
    '  divider: ',
    '  new',
  ]);
});

/** A card with a button and a part that the user drags within the card. */
const openControls = (page, options) =>
  runTask(
    page,
    async options => {
      window.extra = {
        card: {
          mount: el => {
            el.innerHTML =
              '<div class="card" style="padding:12px;border:1px solid"><button>save</button><div class="handle" tabindex="0" style="width:120px;height:40px">handle</div><input></div>';
            return { dispose() {} };
          },
        },
      };
      await openCard(options);
    },
    options
  );

await check('keys on a control in a card stay in the card', async page => {
  await openControls(page);
  await caret(page, 'below', 'Home');
  await press(page, 'ArrowUp');
  assert(await isCardSelected(page));
  await page.locator('.card button').focus();
  await press(page, 'Backspace', 'Delete', 'ArrowDown', 'ArrowUp', 'Tab');
  assert.deepEqual(await tree(page), whole);
  await page.locator('.card .handle').focus();
  await press(page, 'Delete', 'Backspace', 'Enter', ' ');
  assert.deepEqual(await tree(page), whole);
  // Shortcuts of the editor are still the editor's.
  await caret(page, 'below');
  await page.keyboard.type('!');
  await page.locator('.card button').focus();
  await press(page, `${mod}+z`);
  assert.deepEqual(await tree(page), whole);
});

await check('keys on a card control keep the note on a canvas', async page => {
  await openControls(page, { mode: 'edgeless' });
  const all = await tree(page);
  const card = page.locator('.card');
  const { x, y, width } = await card.boundingBox();
  // Twice opens the note for editing, where the card can be used.
  await page.mouse.dblclick(x + width - 20, y + 10);
  await settle(page);
  // The keyboard reaches the button while the block is still selected.
  await page.evaluate(() => selectBlock(card));
  await settle(page);
  await page.locator('.card button').focus();
  await press(page, 'Backspace', 'Delete');
  assert.deepEqual(await tree(page), all);
  // A drag in the card is the card's.
  const at = () => page.locator('affine-edgeless-note').boundingBox();
  const before = await at();
  const box = await page.locator('.card .handle').boundingBox();
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 90, { steps: 6 });
  await page.mouse.up();
  await settle(page);
  assert.deepEqual(await at(), before);
  assert.deepEqual(await tree(page), all);
});

await check('the items of a list in a card can be reordered', async page => {
  await runTask(page, async () => {
    window.moves = [];
    window.extra = {
      card: {
        mount: el => {
          el.innerHTML =
            '<ul class="list" style="margin:0"><li data-sort-id="one" style="height:40px">one</li><li data-sort-id="two" style="height:40px">two</li></ul>';
          const list = el.querySelector('ul');
          return ctx.ui.sortable(list, {
            items: 'li',
            onMove: (id, to) => {
              moves.push([id, to.before ?? null]);
              list.insertBefore(
                list.querySelector(`[data-sort-id="${id}"]`),
                to.before
                  ? list.querySelector(`[data-sort-id="${to.before}"]`)
                  : null
              );
            },
          });
        },
      },
    };
    await openCard();
  });
  const item = id => page.locator(`[data-sort-id="${id}"]`);
  const one = await item('one').boundingBox();
  await page.mouse.move(one.x + 20, one.y + 10);
  await page.mouse.down();
  await page.mouse.move(one.x + 20, one.y + 75, { steps: 6 });
  await page.mouse.up();
  await settle(page);
  assert.deepEqual(await page.evaluate(() => moves), [['one', null]]);
  assert.deepEqual(await tree(page), whole);
  assert(!(await isCardSelected(page)));

  await item('one').focus();
  await press(page, ' ', 'ArrowUp', 'Enter');
  assert.deepEqual(await page.evaluate(() => moves.at(-1)), ['one', 'two']);
  await press(page, ' ', 'Escape', 'Delete', 'Backspace');
  assert.deepEqual(await tree(page), whole);
});

await finish();
