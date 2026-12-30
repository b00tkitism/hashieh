// Inline tokens, marks and text decorations of plugins under the real editor.
//   node test/editor-adapters.mjs [--webkit]
import assert from 'node:assert/strict';

import {
  caret as focus,
  check,
  finish,
  isWebKit,
  mod,
  runTask,
  settle,
  undo,
} from './custom-page.mjs';

/** A line `text`, in which `|x|` stands for a token with the value x. */
const open = (page, text, spec = {}) =>
  runTask(
    page,
    async ([text, spec]) => {
      window.chips = [];
      window.registerMore = api => {
        api.registerInline({
          name: 'cardsChip',
          fields: ['cardsColor'],
          prefix: '[[',
          suffix: ']]',
          mount: (el, props) => {
            const chip = { el, props };
            chips.push(chip);
            el.innerHTML = '<b class="chip" style="padding:0 4px"></b>';
            el.firstChild.textContent = props.cardsChip;
            return { dispose: () => chips.splice(chips.indexOf(chip), 1) };
          },
          ...spec,
        });
        api.registerInline({ name: 'cardsSpoiler', mark: 'my-spoiler' });
      };
      await start(true, ['cardsChip', 'cardsColor', 'cardsSpoiler']);
      await openNote({
        fill: (store, note) => {
          window.line = store.addBlock(
            'affine:paragraph',
            { text: new YText('') },
            note
          );
          window.last = store.addBlock(
            'affine:paragraph',
            { text: new YText('last') },
            note
          );
        },
      });
      doc.transact(() => {
        let offset = 0;
        for (const [i, part] of text.split('|').entries()) {
          const value = i % 2 ? `[[${part}]]` : part;
          if (i % 2) {
            doc.insertInline(line, offset, value, {
              cardsChip: part,
              cardsColor: 'red',
            });
          } else if (part) {
            doc.replaceText(line, offset, 0, part);
          }
          offset += value.length;
        }
      });
      store.resetHistory();
      await new Promise(resolve => setTimeout(resolve, 100));
    },
    [text, spec]
  );
const text = page =>
  page.evaluate(() => store.getModelById(line).props.text.toString());
const caretAt = async (page, index) => {
  await focus(page, 'last');
  await page.evaluate(index => {
    std.selection.setGroup('note', [
      std.selection.create(TextSelection, {
        from: { blockId: line, index, length: 0 },
        to: null,
      }),
    ]);
  }, index);
  await settle(page);
};
const caret = page =>
  page.evaluate(() => {
    const item = std.selection.find(TextSelection);
    return item && [item.from.index, item.from.length];
  });
const chips = page => page.locator('.chip').allTextContents();
const press = async (page, ...keys) => {
  for (const key of keys) {
    await page.keyboard.press(key);
    await settle(page);
  }
};

await check(
  'a token renders, and the text around it can be edited',
  async page => {
    await open(page, 'ab|one|cd');
    assert.deepEqual(await chips(page), ['one']);
    // Beside it on both sides.
    await caretAt(page, 9);
    await page.keyboard.type('X');
    await settle(page);
    assert.equal(await text(page), 'ab[[one]]Xcd');
    await caretAt(page, 2);
    await page.keyboard.type('Y');
    await settle(page);
    assert.equal(await text(page), 'abY[[one]]Xcd');
    assert.deepEqual(await chips(page), ['one']);
    await press(page, 'Backspace');
    assert.equal(await text(page), 'ab[[one]]Xcd');
    assert.deepEqual(await chips(page), ['one']);
  }
);

await check('one arrow key crosses a token', async page => {
  await open(page, 'ab|one|cd');
  const walk = async (from, key) => {
    await caretAt(page, from);
    const seen = [];
    for (let i = 0; i < 3; i++) {
      await press(page, key);
      seen.push((await caret(page))?.[0]);
    }
    return seen;
  };
  assert.deepEqual(await walk(1, 'ArrowRight'), [2, 9, 10]);
  assert.deepEqual(await walk(10, 'ArrowLeft'), [9, 2, 1]);
  await caretAt(page, 1);
  await press(page, 'Shift+ArrowRight', 'Shift+ArrowRight');
  assert.deepEqual(await caret(page), [1, 8]);
  await press(page, 'Backspace');
  assert.equal(await text(page), 'acd');
  await undo(page);
  assert.equal(await text(page), 'ab[[one]]cd');
});

await check(
  'a token at the ends of a line leaves room for the caret',
  async page => {
    await open(page, '|one|');
    await caretAt(page, 0);
    await page.keyboard.type('a');
    await settle(page);
    assert.equal(await text(page), 'a[[one]]');
    await press(page, 'End');
    await page.keyboard.type('b');
    await settle(page);
    assert.equal(await text(page), 'a[[one]]b');
    assert.deepEqual(await chips(page), ['one']);
  }
);

await check('a token is deleted as a whole', async page => {
  await open(page, 'ab|one|cd');
  const deleted = async (from, key, want, shown) => {
    await caretAt(page, from);
    await press(page, key);
    assert.equal(await text(page), want, key);
    assert.deepEqual(await chips(page), shown);
    await undo(page);
    assert.equal(await text(page), 'ab[[one]]cd');
    assert.deepEqual(await chips(page), ['one']);
  };
  await deleted(9, 'Backspace', 'abcd', []);
  await deleted(2, 'Delete', 'abcd', []);
  // Text beside the token does not take it along.
  await deleted(10, 'Backspace', 'ab[[one]]d', ['one']);
  await deleted(1, 'Delete', 'a[[one]]cd', ['one']);
});

await check('identical tokens beside each other stay apart', async page => {
  await open(page, '|one||one|');
  assert.deepEqual(await chips(page), ['one', 'one']);
  assert.deepEqual(
    await page.evaluate(() => chips.map(({ props }) => props.range())),
    [
      { start: 0, length: 7 },
      { start: 7, length: 7 },
    ]
  );
  await caretAt(page, 7);
  await page.keyboard.type('-');
  await settle(page);
  assert.equal(await text(page), '[[one]]-[[one]]');
  assert.deepEqual(await chips(page), ['one', 'one']);
  await caretAt(page, 15);
  await press(page, 'Backspace');
  assert.equal(await text(page), '[[one]]-');
  assert.deepEqual(await chips(page), ['one']);
});

await check('a token knows its place and can change itself', async page => {
  await open(page, 'ab|one||one|cd');
  const state = () =>
    page.evaluate(() =>
      chips.map(({ props: { fields, docId, blockId, readonly, range } }) => [
        { ...fields },
        docId === doc.id && blockId === line && !readonly,
        range(),
      ])
    );
  const one = { cardsChip: 'one', cardsColor: 'red' };
  assert.deepEqual(await state(), [
    [one, true, { start: 2, length: 7 }],
    [one, true, { start: 9, length: 7 }],
  ]);
  // Text that someone adds before them moves them, without a new mount.
  await page.evaluate(() => {
    window.first = chips[0].el;
    store.getModelById(line).props.text.insert('++', 0);
  });
  await settle(page);
  assert(await page.evaluate(() => chips[0].el === first));
  assert.deepEqual((await state())[1][2], { start: 11, length: 7 });
  // The second one renames itself and takes another color.
  const renamed = await page.evaluate(() => {
    store.resetHistory();
    const { blockId, range } = chips[1].props;
    const { start, length } = range();
    let result;
    doc.transact(() => {
      result = doc.setInline(
        blockId,
        start,
        length,
        { cardsChip: 'second', cardsColor: 'blue' },
        '[[one]]'
      );
    });
    return result;
  });
  assert.deepEqual(renamed, { start: 11, length: 10 });
  await settle(page);
  assert.equal(await text(page), '++ab[[one]][[second]]cd');
  assert.deepEqual(await state(), [
    [one, true, { start: 4, length: 7 }],
    [
      { cardsChip: 'second', cardsColor: 'blue' },
      true,
      { start: 11, length: 10 },
    ],
  ]);
  await page.evaluate(() => store.undo());
  assert.equal(await text(page), '++ab[[one]][[one]]cd');
  assert.equal(await page.evaluate(() => store.canUndo), false);
});

await check('fields and marks change on text that is there', async page => {
  await open(page, 'plain text');
  const runs = () => page.evaluate(() => doc.textRuns(line));
  const set = (...args) =>
    page.evaluate(args => {
      try {
        doc.transact(() => doc.setInline(line, ...args));
      } catch (error) {
        return error.code;
      }
    }, args);
  await page.evaluate(() => {
    doc.transact(() => doc.formatText(line, 2, 6, { bold: true }));
    store.resetHistory();
  });
  assert.equal(await set(0, 5, { cardsSpoiler: 'true' }), undefined);
  assert.deepEqual(await runs(), [
    { insert: 'pl', attributes: { cardsSpoiler: 'true' } },
    { insert: 'ain', attributes: { cardsSpoiler: 'true', bold: true } },
    { insert: ' te', attributes: { bold: true } },
    { insert: 'xt' },
  ]);
  await settle(page);
  assert.equal(
    (await page.locator('mark.my-spoiler').allTextContents()).join(''),
    'plain'
  );
  assert.equal(await set(1, 4, { cardsSpoiler: null }), undefined);
  assert.equal((await runs())[0].insert, 'p');
  assert.equal((await runs())[2].attributes.bold, true);
  await page.evaluate(() => (store.undo(), store.undo()));
  assert.equal((await runs()).length, 3);
  // The selected text becomes a token, which keeps its format.
  assert.equal(await set(2, 3, { cardsChip: 'ain' }, 'ain'), undefined);
  assert.equal(await text(page), 'pl[[ain]] text');
  assert.deepEqual((await runs())[1], {
    insert: '[[ain]]',
    attributes: { cardsChip: 'ain', bold: true },
  });
  // Without its name it is text again.
  assert.equal(await set(2, 7, { cardsChip: null }), undefined);
  assert.equal((await runs()).length, 3);
  for (const [args, code] of [
    [[0, 5, { bold: 'true' }], 'invalid'],
    [[0, 5, { linkedTag: 'x' }], 'invalid'],
    [[0, 5, { cardsSpoiler: '' }], 'invalid'],
    [[0, 5, {}], 'invalid'],
    [[0, 0, { cardsSpoiler: 'x' }], 'invalid'],
    [[0, 99, { cardsSpoiler: 'x' }], 'invalid'],
    [[0, 5, { cardsColor: 'red' }], 'invalid'],
    [[0, 5, { cardsSpoiler: 'x' }, 'other'], 'stale'],
  ]) {
    const before = JSON.stringify(await runs());
    assert.equal(await set(...args), code, JSON.stringify(args));
    assert.equal(JSON.stringify(await runs()), before);
  }
  await page.evaluate(() =>
    doc.transact(() => doc.replaceText(line, 0, 0, '😀'))
  );
  assert.equal(await set(1, 3, { cardsSpoiler: 'x' }), 'invalid');
});

await check('a token in right-to-left text', async page => {
  await open(page, 'سلام |یک| دنیا');
  await page.evaluate(() => {
    document.querySelector(`[data-block-id="${line}"]`).dir = 'rtl';
  });
  await caretAt(page, 5);
  // Left is onward.
  await press(page, 'ArrowLeft');
  assert.equal((await caret(page))[0], 11);
  await press(page, 'ArrowRight');
  assert.equal((await caret(page))[0], 5);
});

await check('text composed beside a token', async page => {
  if (isWebKit) {
    return;
  }
  await open(page, 'ab|one|cd');
  const session = await page.context().newCDPSession(page);
  const compose = async (index, value) => {
    await caretAt(page, index);
    for (const part of ['に', value]) {
      await session.send('Input.imeSetComposition', {
        text: part,
        selectionStart: part.length,
        selectionEnd: part.length,
      });
    }
    await session.send('Input.insertText', { text: value });
    await settle(page);
  };
  await compose(9, '日本');
  assert.equal(await text(page), 'ab[[one]]日本cd');
  await compose(2, '語');
  assert.equal(await text(page), 'ab語[[one]]日本cd');
  assert.deepEqual(await chips(page), ['one']);
});

await check(
  'tokens and marks survive copy, paste and a stopped plugin',
  async page => {
    await open(page, 'ab|one|cd');
    if (!isWebKit) {
      await caretAt(page, 0);
      await press(page, 'Shift+End', `${mod}+c`, 'End', `${mod}+v`);
      assert.equal(await text(page), 'ab[[one]]cdab[[one]]cd');
      assert.deepEqual(await chips(page), ['one', 'one']);
      await undo(page);
    }
    const before = await page.evaluate(() => [...stateOf()].join());
    await page.evaluate(() => {
      window.entry.lifetime.dispose();
    });
    await settle(page);
    assert.equal(await page.evaluate(() => [...stateOf()].join()), before);
    assert.equal(await page.evaluate(() => chips.length), 0);
    await runTask(page, async () => {
      const update = stateOf();
      await start(false);
      await openNote({ update });
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    assert.equal(
      (await page.locator('affine-paragraph v-line').first().textContent())
        .replaceAll(/[\u200b\ufeff]/g, '')
        .trim(),
      'ab[[one]]cd'
    );
  }
);

await check(
  'decorations follow the text, and report a failure once',
  async page => {
    await open(page, 'a TODO b');
    await page.evaluate(() => {
      window.clicked = [];
      window.failing = false;
      window.token = ctx.ui.decorateText({
        tone: 'warning',
        ranges(value) {
          if (failing) {
            throw new Error('Broken ranges');
          }
          return [...value.matchAll(/TODO/g)].map(match => ({
            start: match.index,
            end: match.index + 4,
          }));
        },
        click: value => clicked.push(value),
      });
    });
    await settle(page);
    const marked = () =>
      page.evaluate(() =>
        [...CSS.highlights.values()].flatMap(highlight =>
          [...highlight].map(String)
        )
      );
    assert.deepEqual(await marked(), ['TODO']);
    await caretAt(page, 8);
    await page.keyboard.type(' TODO');
    await settle(page);
    assert.deepEqual(await marked(), ['TODO', 'TODO']);
    const { x, y } = await page.evaluate(() => {
      const [range] = [...CSS.highlights.values()].flatMap(value => [...value]);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
    await page.mouse.click(x, y);
    await settle(page);
    assert.deepEqual(await page.evaluate(() => clicked), ['TODO']);
    assert.equal(await text(page), 'a TODO b TODO');
    await page.evaluate(() => (window.failing = true));
    await page.keyboard.type('abc');
    await settle(page);
    assert.equal(
      await page.evaluate(
        () =>
          entry.problems.records.filter(({ error }) => /Broken/.test(error))
            .length
      ),
      1
    );
    await page.evaluate(() => token.dispose());
    assert.deepEqual(await marked(), []);
  }
);

await finish();
