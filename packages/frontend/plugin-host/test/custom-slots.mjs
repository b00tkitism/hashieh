// Custom blocks that show lines and editable text of the note in their view.
//   node test/custom-slots.mjs [--webkit]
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
} from './custom-page.mjs';

/**
 * A note with the lines `above` and `below`, and between them a `box`, which
 * shows lines, or a `callout`, which also shows its text. The view begins with the
 * HTML in `top`, and can have more in front of these parts and after them.
 */
const open = async (page, name, options = {}) => {
  await runTask(
    page,
    async ([
      name,
      {
        lines = ['one', 'two'],
        top = '<b>Tip</b> <input> <button>flip</button>',
        before = '',
        after = '',
        ...options
      },
    ]) => {
      window.moreFlavours = ['box', 'callout', 'title'];
      window.mounts = 0;
      window.registerMore = api => {
        const mount = parts => (el, props) => {
          mounts++;
          window.view = { el, props };
          el.innerHTML = `<div class="box" style="border:1px solid;padding:12px">${top}</div>`;
          el.firstChild.insertAdjacentHTML('beforeend', before);
          const slots = parts.map(part => {
            const slot = document.createElement('div');
            slot.className = `slot-${part}`;
            el.firstChild.append(slot);
            return props[part === 'text' ? 'renderText' : 'renderChildren'](
              slot
            );
          });
          el.firstChild.insertAdjacentHTML('beforeend', after);
          return {
            update: next => void (window.view.props = next),
            dispose: () => slots.forEach(slot => slot.dispose()),
          };
        };
        const spec = { version: 1, defaults: { tone: 'info' } };
        const id = 'org.example.cards';
        api.registerBlock({
          ...spec,
          flavour: `${id}:box`,
          children: true,
          mount: mount(['children']),
          ...window.boxSpec,
        });
        api.registerBlock({
          ...spec,
          flavour: `${id}:callout`,
          label: 'Callout',
          children: true,
          editableText: true,
          mount: mount(['text', 'children']),
        });
        api.registerBlock({
          ...spec,
          flavour: `${id}:title`,
          editableText: true,
          mount: mount(['text']),
        });
      };
      await start();
      await openNote({
        ...options,
        fill: (store, note) => {
          const add = text =>
            store.addBlock('affine:paragraph', { text: new YText(text) }, note);
          window.above = add('above');
          window.below = add('below');
        },
      });
      doc.transact(() => {
        window.card = doc.insertCustomBlock(
          {
            flavour: `org.example.cards:${name}`,
            text: 'head',
            props: { tone: 'info' },
          },
          above
        );
      });
      window.holder = doc.parent(card);
      doc.transact(() => {
        for (const text of lines) {
          doc.insertBlock(card, { flavour: 'affine:paragraph', text });
        }
      });
      store.resetHistory();
    },
    [name, options]
  );
  await settle(page);
};
const box = ['above', 'head', '  box: head', '  one', '  two', 'below'];
const callout = ['above', 'head', '  callout: ', '  one', '  two', 'below'];
/** The text that the user can read in the view and below it. */
const shown = page =>
  page.evaluate(() =>
    [
      ...document.querySelectorAll(
        ':is(affine-note, affine-edgeless-note) v-line'
      ),
    ]
      .filter(el => el.checkVisibility())
      .map(
        el =>
          (el.closest('.box') ? '|' : '') +
          el.textContent.replaceAll(/[\u200b\u200c\ufeff]/g, '').trim()
      )
  );
const waitForShown = async (page, expected, label) => {
  const target = JSON.stringify(expected);
  await page
    .waitForFunction(
      target =>
        JSON.stringify(
          [
            ...document.querySelectorAll(
              ':is(affine-note, affine-edgeless-note) v-line'
            ),
          ]
            .filter(el => el.checkVisibility())
            .map(
              el =>
                (el.closest('.box') ? '|' : '') +
                el.textContent.replaceAll(/[\u200b\u200c\ufeff]/g, '').trim()
            )
        ) === target,
      target
    )
    .catch(() => {});
  assert.deepEqual(await shown(page), expected, label);
};
const selection = page =>
  page.evaluate(() =>
    std.selection.value
      .filter(item => item.group === 'note')
      .map(item => item.toJSON())
  );
const selectedCard = page =>
  page.evaluate(() => selectedBlocks().join() === card);

await check('lines in a view are lines of the note', async page => {
  await open(page, 'box');
  assert.deepEqual(await tree(page), box);
  assert.deepEqual(await shown(page), ['above', '|one', '|two', 'below']);
  await caret(page, 'one');
  await page.keyboard.type('!');
  await page.keyboard.press('Enter');
  await page.keyboard.type('new');
  await settle(page);
  assert.deepEqual(await shown(page), [
    'above',
    '|one!',
    '|new',
    '|two',
    'below',
  ]);
  // Backspace joins two lines in there.
  await caret(page, 'two', 'Home');
  await page.keyboard.press('Backspace');
  await settle(page);
  assert.deepEqual(await tree(page), [
    'above',
    'head',
    '  box: head',
    '  one!',
    '  new',
    'two',
    'below',
  ]);
  await undo(page);
  // Arrows go in and out. The block is a stop on the way, as other cards are.
  await caret(page, 'above');
  const first = await page.evaluate(
    () => store.getModelById(holder).children[1].id
  );
  for (const [key, id] of [
    ['ArrowDown', await page.evaluate(() => card)],
    ['ArrowDown', first],
    ['ArrowUp', await page.evaluate(() => card)],
    ['ArrowUp', await page.evaluate(() => above)],
  ]) {
    await page.keyboard.press(key);
    await settle(page);
    const [item] = await selection(page);
    assert.equal(item.from?.blockId ?? item.blockId, id, key);
  }
  assert.equal(await page.evaluate(() => mounts), 1);
});

await check('the frame of a view is not text', async page => {
  await open(page, 'callout');
  await page.locator('.box input').fill('typed');
  await page.keyboard.press('Backspace');
  assert.equal(await page.locator('.box input').inputValue(), 'type');
  assert.deepEqual(await tree(page), callout);
  // A click beside the text selects the block, with its toolbar.
  await page.locator('.box b').click();
  await settle(page);
  assert(await selectedCard(page));
  await page.getByLabel('Delete', { exact: true }).click();
  await settle(page);
  assert.deepEqual(await tree(page), ['above', 'below']);
  await undo(page);
  assert.deepEqual(await tree(page), callout);
  assert.deepEqual(await shown(page), [
    'above',
    '|head',
    '|one',
    '|two',
    'below',
  ]);
});

await check('the text of a view is edited in place', async page => {
  await open(page, 'callout');
  await caret(page, 'head');
  await page.keyboard.type('er');
  await settle(page);
  assert.deepEqual(await page.evaluate(() => doc.customBlock(card)), {
    flavour: 'org.example.cards:callout',
    text: 'header',
    props: { tone: 'info' },
  });
  assert.equal(await page.evaluate(() => view.props.text), 'header');
  assert.equal(await page.evaluate(() => mounts), 1);
  // Enter splits it into the first line.
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await settle(page);
  await page.keyboard.press('Enter');
  await page.keyboard.type('+');
  await settle(page);
  assert.deepEqual(await shown(page), [
    'above',
    '|head',
    '|+er',
    '|one',
    '|two',
    'below',
  ]);
  // The plugin changes the same text.
  await page.evaluate(() =>
    doc.transact(() => doc.updateCustomBlock(card, { text: 'by plugin' }))
  );
  await settle(page);
  assert.equal((await shown(page))[1], '|by plugin');
});

await check('Backspace at the start takes the frame away', async page => {
  await open(page, 'callout');
  await caret(page, 'head', 'Home');
  await page.keyboard.press('Backspace');
  await settle(page);
  assert.deepEqual(await tree(page), [
    'above',
    'head',
    '  one',
    '  two',
    'below',
  ]);
  assert.deepEqual(await shown(page), ['above', 'head', 'one', 'two', 'below']);
  assert.equal(await page.locator('.box').count(), 0);
  await page.keyboard.type('a');
  await settle(page);
  assert.equal((await shown(page))[1], 'ahead');
  await undo(page);
  await undo(page);
  await settle(page);
  assert.deepEqual(await tree(page), callout);
  assert.equal((await shown(page))[1], '|head');
});

await check(
  'deleting, copying and moving takes the lines along',
  async page => {
    for (const [name, whole] of [
      ['box', box],
      ['callout', callout],
    ]) {
      await open(page, name);
      await caret(page, 'above');
      await page.evaluate(() => selectBlock(card));
      await page.keyboard.press('Backspace');
      await settle(page);
      assert.deepEqual(await tree(page), ['above', 'below']);
      await undo(page);
      assert.deepEqual(await tree(page), whole);
      if (!isWebKit) {
        await page.evaluate(() => selectBlock(card));
        await page.keyboard.press(`${mod}+c`);
        await caret(page, 'below');
        await page.keyboard.press(`${mod}+v`);
        await settle(page);
        assert.deepEqual(await tree(page), [...whole, ...whole.slice(1, -1)]);
        assert.equal(await page.locator('.box').count(), 2);
        await undo(page);
      }
      await page.evaluate(() =>
        doc.transact(() => doc.moveBlock(card, { after: below }))
      );
      await settle(page);
      assert.deepEqual(await tree(page), [
        'above',
        'below',
        ...whole.slice(1, -1),
      ]);
      assert.equal((await shown(page)).at(-1), '|two');
    }
  }
);

await check('methods for blocks take the lines in a view', async page => {
  await open(page, 'box');
  const run = (method, ...args) =>
    page.evaluate(
      ([method, args]) => {
        try {
          doc.transact(() => doc[method](...args));
        } catch (error) {
          return error.code;
        }
        return tree();
      },
      [method, args]
    );
  const { card, holder, above, below, first } = await page.evaluate(() => ({
    card,
    holder,
    above,
    below,
    first: store.getModelById(holder).children[1].id,
  }));
  const inside = ['above', 'head', '  box: head'];
  assert.deepEqual(await run('moveBlock', below, card, first), [
    ...inside,
    '  below',
    '  one',
    '  two',
  ]);
  assert.deepEqual(await run('moveBlock', first, { parent: card }), [
    ...inside,
    '  below',
    '  two',
    '  one',
  ]);
  for (const to of [card, holder, first]) {
    assert.equal(await run('moveBlock', card, to), 'invalid');
  }
  assert.equal(await run('deleteBlock', card), 'invalid');
  assert.deepEqual(await run('moveBlock', card, { before: above }), [
    'head',
    '  box: head',
    '  below',
    '  two',
    '  one',
    'above',
  ]);
  assert.deepEqual(await run('deleteBlock', card, { recursive: true }), [
    'above',
  ]);
});

await check('a selection goes across the edge of a view', async page => {
  await open(page, 'box');
  await caret(page, 'above', 'End');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Shift+ArrowDown');
  await settle(page);
  const [item] = await selection(page);
  assert.equal(item.from.blockId, await page.evaluate(() => above));
  assert.equal(
    item.to?.blockId,
    await page.evaluate(() => store.getModelById(holder).children[1].id)
  );
});

await check('an empty view offers a line', async page => {
  await open(page, 'box', { lines: [] });
  await page.getByLabel('Add a line').click();
  await settle(page);
  await page.keyboard.type('first');
  await settle(page);
  assert.deepEqual(await shown(page), ['above', '|first', 'below']);
  assert.equal(await page.getByLabel('Add a line').count(), 0);
  // Backspace in the empty line selects the block.
  await page.keyboard.press(`${mod}+a`);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await settle(page);
  assert(await selectedCard(page));
});

const press = async (page, ...keys) => {
  for (const key of keys) {
    await page.keyboard.press(key);
    await settle(page);
  }
};

await check('lines go in and out of a view with Tab', async page => {
  await open(page, 'box');
  await caret(page, 'below');
  await press(page, 'Tab');
  assert.deepEqual(await shown(page), ['above', '|one', '|two', '|below']);
  await press(page, 'Shift+Tab');
  assert.deepEqual(await tree(page), box);
  await page.keyboard.type('!');
  await settle(page);
  assert.equal((await shown(page)).at(-1), 'below!');
});

await check('a selection over a part of a view is deleted', async page => {
  await open(page, 'callout');
  await caret(page, 'above');
  await page.evaluate(() => {
    const [, first] = store.getModelById(holder).children;
    std.selection.setGroup('note', [
      std.selection.create(TextSelection, {
        from: { blockId: above, index: 2, length: 3 },
        to: { blockId: first.id, index: 0, length: 2 },
      }),
    ]);
  });
  await settle(page);
  await press(page, 'Backspace');
  // The text of the block is gone, and with it the frame.
  assert.deepEqual(await shown(page), ['abe', 'two', 'below']);
  assert.equal(await page.locator('.box').count(), 0);
  await undo(page);
  assert.deepEqual(await tree(page), callout);
  assert.equal((await shown(page))[1], '|head');
});

/** Select from a place in one line, by its name on the page, to another. */
const selectText = async (page, from, index, to, length) => {
  await caret(page, 'above');
  await page.evaluate(
    ([from, index, to, length]) => {
      const [, one, two] = store.getModelById(holder).children;
      const ids = { above, below, head: holder, one: one?.id, two: two?.id };
      const rest = store.getModelById(ids[from]).text.length - index;
      std.selection.setGroup('note', [
        std.selection.create(TextSelection, {
          from: { blockId: ids[from], index, length: rest },
          to: { blockId: ids[to], index: 0, length },
        }),
      ]);
    },
    [from, index, to, length]
  );
  await settle(page);
};
const compose = async page => {
  const client = await page.context().newCDPSession(page);
  await client.send('Input.imeSetComposition', {
    text: 'z',
    selectionStart: 1,
    selectionEnd: 1,
  });
  await settle(page);
  await client.send('Input.insertText', { text: 'z' });
  await settle(page);
};

await check(
  'a key replaces a selection that starts in the text of a view',
  async page => {
    // The text stays in its frame, as the text of a list item stays one.
    for (const [name, selected, wanted] of [
      ['callout', ['head', 0, 'below', 2], ['|<>low']],
      ['callout', ['head', 2, 'below', 2], ['|he<>low']],
      ['callout', ['head', 2, 'one', 1], ['|he<>ne', '|two', 'below']],
      ['callout', ['head', 0, 'two', 3], ['|<>', 'below']],
      ['title', ['head', 0, 'below', 2], ['|<>low']],
      ['box', ['one', 1, 'below', 2], ['|o<>low']],
    ]) {
      const keys = ['Backspace', 'Delete', `${mod}+x`, 'z'];
      for (const key of isWebKit ? keys : [...keys, 'compose']) {
        const label = `${name} ${selected.join(' ')} ${key}`;
        await open(page, name, name === 'title' ? { lines: [] } : {});
        const before = await tree(page);
        await selectText(page, ...selected);
        assert.equal((await selection(page)).length, 1, label);
        await (key === 'compose' ? compose(page) : press(page, key));
        const typed = key === 'z' || key === 'compose' ? 'z' : '';
        const lines = wanted.map(line => line.replace('<>', typed));
        await waitForShown(page, ['above', ...lines], label);
        assert.equal(await page.locator('.box').count(), 1, label);
        // The caret is where the selection began.
        await page.keyboard.type('+');
        const next = wanted.map(line => line.replace('<>', `${typed}+`));
        await waitForShown(page, ['above', ...next], label);
        await undo(page);
        if ((await tree(page)).join() !== before.join()) {
          await undo(page);
        }
        assert.deepEqual(await tree(page), before, label);
      }
    }
  }
);

await check(
  'a selection across two slots of a framed view stays in the note',
  async page => {
    await open(page, 'callout');
    await selectText(page, 'head', 2, 'one', 1);
    const details = await page.evaluate(() => {
      document.dispatchEvent(new Event('selectionchange'));
      const range = getSelection().getRangeAt(0);
      const common = range.commonAncestorContainer;
      return {
        commonClass:
          common instanceof Element
            ? common.className
            : common.parentElement?.className,
        noteSelection: std.selection.getGroup('note').length,
      };
    });
    assert.equal(details.commonClass, 'box');
    assert.equal(details.noteSelection, 1);
    await page.keyboard.press(`${mod}+x`);
    await waitForShown(page, ['above', '|hene', '|two', 'below']);

    // Selecting chrome in the frame still drops the note selection.
    await selectText(page, 'head', 0, 'two', 3);
    const afterChrome = await page.evaluate(() => {
      const tip = document.querySelector('.box b').firstChild;
      getSelection().setBaseAndExtent(tip, 0, tip, 3);
      document.dispatchEvent(new Event('selectionchange'));
      return std.selection.getGroup('note').length;
    });
    assert.equal(afterChrome, 0);
  }
);

// The browser cannot replace such lines itself, and then never ends the input.
await check(
  'an input method replaces lines with text of the plugin between them',
  async page => {
    if (isWebKit) {
      return; // Playwright has no input method there.
    }
    const label = '<p>a label</p>';
    const field = '<p contenteditable="true">one field</p><p>a label</p>';
    const last = { title: 'head', callout: 'two', box: 'two' };
    for (const [name, html, from, wanted] of [
      // One Shift+ArrowRight, so to the start of the first line in the view.
      ['title', { top: label }, 'above', ['abovezhead', '|next', 'below']],
      [
        'callout',
        { top: label },
        'above',
        ['abovezhead', 'one', 'two', '|next', 'below'],
      ],
      ['box', { top: label }, 'above', ['abovezone', 'two', '|next', 'below']],
      // From the last line in the view to the start of the text in the next one.
      ['title', { top: field }, 'last', ['above', '|znext', 'below']],
      [
        'title',
        { top: '', after: '<i>a label</i>' },
        'last',
        ['above', '|znext', 'below'],
      ],
      [
        'callout',
        { top: '', after: '<i>a label</i>' },
        'last',
        ['above', '|head', '|one', '|znext', 'below'],
      ],
    ]) {
      const about = `${name} ${JSON.stringify(html)} ${from}`;
      const lines = name === 'title' ? { lines: [] } : {};
      await open(page, name, { ...lines, ...html });
      await page.evaluate(() => {
        const props = { tone: 'info' };
        const flavour = 'org.example.cards:title';
        doc.transact(() => {
          doc.insertCustomBlock({ flavour, text: 'next', props }, holder);
        });
        store.resetHistory();
      });
      await settle(page);
      const before = await tree(page);
      if (from === 'above') {
        await caret(page, 'above');
        await press(page, 'Shift+ArrowRight');
      } else {
        await caret(page, last[name], 'Home');
        await page.evaluate(() => {
          const { focusNode } = getSelection();
          const next = [
            ...document.querySelectorAll('affine-note [data-v-text]'),
          ].find(el => el.textContent === 'next');
          const line = next.closest('v-line');
          getSelection().setBaseAndExtent(focusNode, 0, line, 0);
        });
        await settle(page);
      }
      assert((await selection(page))[0]?.to, about);
      await compose(page);
      assert.deepEqual(await shown(page), wanted, about);
      // What comes next is in the document too, and not only on the page.
      await caret(page, 'below');
      await page.keyboard.type(' more');
      await settle(page);
      assert.deepEqual((await shown(page)).at(-1), 'below more', about);
      assert.deepEqual((await tree(page)).at(-1), 'below more', about);
      await undo(page);
      if ((await tree(page)).join() !== before.join()) {
        await undo(page);
      }
      assert.deepEqual(await tree(page), before, about);
    }
  }
);

// Text of the plugin around the lines, which the user can edit or only read.
const around = {
  editable: {
    before: '<p class="before" contenteditable="true">one field</p>',
    after: '<p class="after" contenteditable="true">one field</p>',
  },
  plain: {
    before: '<p class="before">a label</p>',
    after: '<p class="after">a label</p>',
  },
};
const presses = [
  // From the line, the key, and what Backspace leaves after one press and two.
  ['below', 'ArrowUp', ['two', 'elow'], ['twoelow']],
  ['two', 'ArrowDown', ['t', 'below'], ['tbelow']],
];

await check(
  'Shift and an arrow key go past the text around the lines of a view',
  async page => {
    for (const name of ['callout', 'box']) {
      for (const [from, key, ...wanted] of presses) {
        for (const [i, [last, below]] of wanted.entries()) {
          const label = `${name} ${from} ${key} ${i + 1}`;
          await open(page, name, around.editable);
          await caret(page, from, 'Home');
          await press(
            page,
            'ArrowRight',
            ...Array.from({ length: i + 1 }, () => `Shift+${key}`)
          );
          assert.equal((await selection(page))[0]?.type, 'text', label);
          await press(page, 'Backspace');
          assert.deepEqual(
            await shown(page),
            [
              'above',
              ...(name === 'callout' ? ['|head'] : []),
              '|one',
              `|${last}`,
              ...(below ? [below] : []),
            ],
            label
          );
          assert.equal(await page.locator('.after').count(), 1, label);
        }
      }
      // Up from the first line, over the text of the plugin before it.
      const first = name === 'box' ? 'one' : 'head';
      await open(page, name, around.editable);
      await caret(page, first, 'Home');
      await press(page, 'ArrowRight', 'Shift+ArrowUp', 'z');
      assert.equal((await shown(page))[1], `|z${first.slice(1)}`);
    }
  }
);

await check(
  'dragging into the text around the lines of a view selects only the lines',
  async page => {
    // It can cover the view, and then the pointer is not over that text.
    await page.addStyleTag({
      content: 'affine-toolbar-widget { display: none }',
    });
    for (const [kind, html] of Object.entries(around)) {
      for (const name of ['callout', 'box']) {
        const first = name === 'box' ? 'one' : 'head';
        for (const [from, to] of [
          ['below', '.after'],
          ['two', '.after'],
          [first, '.before'],
          ['above', '.before'],
        ]) {
          for (const key of [`${mod}+x`, 'z']) {
            const label = `${kind} ${name} ${from} ${to} ${key}`;
            await open(page, name, html);
            const before = await shown(page);
            const line = await page
              .locator('affine-note v-line')
              .filter({ hasText: from, visible: true })
              .last()
              .boundingBox();
            const text = await page.locator(to).boundingBox();
            await page.mouse.move(line.x + 14, line.y + line.height / 2);
            await page.mouse.down();
            await page.mouse.move(text.x + 20, text.y + text.height / 2, {
              steps: 6,
            });
            await page.mouse.up();
            await settle(page);
            const at = await page.evaluate(() => getSelection().anchorOffset);
            assert(at > 0 && at < from.length, label);
            assert.equal((await selection(page)).length, 1, label);
            await press(page, key);
            const typed = key === 'z' ? 'z' : '';
            const isUp = from === 'below' || to === '.before';
            const left =
              isUp && from !== 'above'
                ? typed + from.slice(at)
                : from.slice(0, at) + typed;
            await waitForShown(
              page,
              before.map(line =>
                line.replace('|', '') === from ? line.replace(from, left) : line
              ),
              label
            );
          }
        }
      }
    }
  }
);

await check('a line that becomes a list has no frame', async page => {
  await open(page, 'callout');
  await caret(page, 'head', 'Home');
  await page.keyboard.type('- ');
  await settle(page);
  assert.deepEqual(await tree(page), [
    'above',
    'list: head',
    '  one',
    '  two',
    'below',
  ]);
  await undo(page);
  await settle(page);
  assert.equal(await page.locator('.box').count(), 1);
});

await check('a view inside a view', async page => {
  await open(page, 'box');
  await page.evaluate(() => {
    doc.transact(() => {
      window.inner = doc.insertCustomBlock(
        {
          flavour: 'org.example.cards:callout',
          text: 'inner',
          props: { tone: 'info' },
        },
        { parent: card }
      );
      doc.insertBlock(inner, { flavour: 'affine:paragraph', text: 'deep' });
    });
  });
  await settle(page);
  assert.equal(await page.locator('.box .box').count(), 1);
  await caret(page, 'deep');
  await page.keyboard.type('er');
  await page.locator('.box .box input').fill('x');
  await settle(page);
  assert.deepEqual(await shown(page), [
    'above',
    '|one',
    '|two',
    '|inner',
    '|deeper',
    'below',
  ]);
  await page.locator('.box .box b').click();
  await settle(page);
  assert(await page.evaluate(() => selectedBlocks().join() === inner));
  await page.evaluate(() =>
    doc.transact(() => doc.moveBlock(card, { before: above }))
  );
  await settle(page);
  assert.equal(await page.locator('.box .box').count(), 1);
  assert.equal((await shown(page))[3], '|deeper');
});

await check('a view can move its slots and take them back', async page => {
  await open(page, 'callout');
  await page.evaluate(() => {
    const box = view.el.firstChild;
    const wrapper = document.createElement('section');
    box.append(wrapper);
    wrapper.append(view.el.querySelector('.slot-text'));
    wrapper.append(view.el.querySelector('.slot-children'));
  });
  await settle(page);
  const all = ['above', '|head', '|one', '|two', 'below'];
  assert.deepEqual(await shown(page), all);
  await caret(page, 'one');
  await page.keyboard.type('!');
  await page.evaluate(() => view.el.querySelector('.slot-children').remove());
  await settle(page);
  assert.deepEqual(await shown(page), [
    'above',
    '|head',
    'one!',
    'two',
    'below',
  ]);
  assert.equal(await page.evaluate(() => mounts), 1);
});

if (!isWebKit) {
  await check(
    'the drag handle moves lines into a view, and the view',
    async page => {
      await open(page, 'box');
      const line = name =>
        page.evaluate(
          name => `affine-paragraph[data-block-id="${window[name]}"]`,
          name
        );
      await page.evaluate(() => {
        window.last = store.getModelById(holder).children[2].id;
      });
      await drag(page, await line('below'), await line('last'), 'after');
      assert.deepEqual(await shown(page), ['above', '|one', '|two', '|below']);
      await undo(page);
      await drag(page, '.box b', await line('below'), 'after');
      assert.deepEqual(await tree(page), [
        'above',
        'below',
        ...box.slice(1, -1),
      ]);
    }
  );
}

await check('an archive and Markdown have the lines once', async page => {
  await open(page, 'callout');
  const markdown = await runTask(page, async () =>
    (await exportNote('markdown')).text()
  );
  for (const text of ['head', 'one', 'two']) {
    assert.equal(markdown.split(text).length, 2, markdown);
  }
  await runTask(page, async () => importNote(await exportNote('zip')));
  await settle(page);
  assert.deepEqual(await tree(page), callout);
  assert.equal((await shown(page))[1], '|head');
});

await check('two people type in the text at once', async page => {
  await open(page, 'callout');
  await caret(page, 'head');
  await page.evaluate(() => {
    const other = new Y.Doc();
    Y.applyUpdate(other, stateOf());
    other.getMap('blocks').get(holder).get('prop:text').insert(0, 'my ');
    window.update = Y.encodeStateAsUpdate(other);
  });
  await page.keyboard.type('er');
  await page.evaluate(() => Y.applyUpdate(store.spaceDoc, update));
  await settle(page);
  assert.equal((await shown(page))[1], '|my header');
  await page.keyboard.type('s');
  await settle(page);
  assert.equal((await shown(page))[1], '|my headers');
  assert.equal(await page.evaluate(() => mounts), 1);
});

await check(
  'without the plugin, or if its view fails, all of it is editable',
  async page => {
    await open(page, 'callout');
    await runTask(page, async () => {
      const update = stateOf();
      await start(false);
      await openNote({ update });
      window.note = store.getModelsByFlavour('affine:note')[0].id;
    });
    await settle(page);
    assert.deepEqual(await shown(page), [
      'above',
      'head',
      'one',
      'two',
      'below',
    ]);
    await caret(page, 'one');
    await page.keyboard.type('!');
    await settle(page);
    assert.equal((await shown(page))[2], 'one!');

    await page.evaluate(() => {
      window.boxSpec = {
        mount: () => {
          throw new Error('Broken view');
        },
      };
    });
    await open(page, 'box');
    assert.deepEqual(await shown(page), ['above', 'one', 'two', 'below']);
    await caret(page, 'one');
    await page.keyboard.type('!');
    await settle(page);
    assert.equal((await shown(page))[1], 'one!');
  }
);

await check('a canvas, a phone and a read-only note', async page => {
  for (const options of [{ mode: 'edgeless' }, { scope: 'mobile-page' }]) {
    await open(page, 'callout', options);
    await page.locator('.box').waitFor();
    await settle(page);
    assert.deepEqual(await shown(page), [
      'above',
      '|head',
      '|one',
      '|two',
      'below',
    ]);
  }
  await page.evaluate(() => (store.readonly = true));
  await settle(page);
  assert.equal((await shown(page)).length, 5);
  assert.equal(await page.evaluate(() => view.props.readonly), true);
});

await check('a code block takes the text of selected views', async page => {
  const toCode = async (name, ids, expected, options) => {
    await open(page, name, options);
    const before = await tree(page);
    await caret(page, 'above');
    await page.evaluate(ids => selectBlock(...ids.map(id => window[id])), ids);
    await press(page, `${mod}+Alt+c`);
    assert.deepEqual(await tree(page), expected, `${name} ${ids}`);
    await undo(page);
    assert.deepEqual(await tree(page), before);
  };
  for (const name of ['box', 'callout']) {
    await toCode(name, ['card'], ['above', 'code: head\none\ntwo', 'below']);
    await toCode(
      name,
      ['card', 'below'],
      ['above', 'code: head\none\ntwo\nbelow']
    );
    await toCode(
      name,
      ['above', 'card', 'below'],
      ['code: above\nhead\none\ntwo\nbelow']
    );
  }
  await toCode('title', ['card', 'below'], ['above', 'code: head\nbelow'], {
    lines: [],
  });
});

await check('a linked note takes a view with its lines', async page => {
  for (const [name, whole] of [
    ['box', box],
    ['callout', callout],
  ]) {
    await open(page, name);
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(card));
    await press(page, `${mod}+Shift+l`);
    await page.waitForFunction(() => collection.docs.size === 2);
    await settle(page);
    assert.deepEqual(await tree(page), [
      'above',
      'embed-linked-doc: ',
      'below',
    ]);
    const texts = await page.evaluate(() =>
      [...collection.docs.values()]
        .at(-1)
        .getStore()
        .getModelsByFlavour('affine:paragraph')
        .map(({ yBlock }) => yBlock.get('prop:text').toString())
    );
    assert.deepEqual(texts.sort(), ['head', 'one', 'two']);
    await undo(page);
    assert.deepEqual(await tree(page), whole);
  }
  // A selection that ends in the view leaves the other lines.
  for (const [name, whole] of [
    ['box', box],
    ['callout', callout],
  ]) {
    await open(page, name);
    await caret(page, 'above');
    await page.evaluate(() => {
      const [, first] = store.getModelById(holder).children;
      std.selection.setGroup('note', [
        std.selection.create(TextSelection, {
          from: { blockId: above, index: 0, length: 5 },
          to: { blockId: first.id, index: 0, length: 3 },
        }),
      ]);
    });
    await page.getByLabel('Create Linked Doc').click();
    await page.waitForFunction(() => collection.docs.size === 2);
    await settle(page);
    const left = ['embed-linked-doc: ', 'two', 'below'];
    assert.deepEqual(await tree(page), left, name);
    // The button took the focus from the editor.
    await page.evaluate(() => store.undo());
    await settle(page);
    assert.deepEqual(await tree(page), whole);
  }
});

await check('a line joins the text of a view above it', async page => {
  await open(page, 'callout');
  await caret(page, 'one', 'Home');
  await press(page, 'Backspace');
  assert.deepEqual(await tree(page), [
    'above',
    'headone',
    '  callout: ',
    '  two',
    'below',
  ]);
  await page.keyboard.type('+');
  await settle(page);
  assert.equal((await shown(page))[1], '|head+one');
  await undo(page);
  await undo(page);
  // Delete at the end of the text does the same.
  await caret(page, 'head');
  await press(page, 'Delete');
  assert.deepEqual(await shown(page), ['above', '|headone', '|two', 'below']);
  for (const name of ['title', 'callout']) {
    await open(page, name, { lines: [] });
    await caret(page, 'below', 'Home');
    await press(page, 'Backspace');
    assert.deepEqual(await tree(page), ['above', 'headbelow', `  ${name}: `]);
  }
  // From the view itself, the way up still leaves it.
  await page.evaluate(() => selectBlock(card));
  await press(page, 'ArrowUp');
  const [item] = await selection(page);
  assert.equal(
    item.from?.blockId ?? item.blockId,
    await page.evaluate(() => above)
  );
});

await check('a view goes back out with its lines', async page => {
  for (const [name, whole] of [
    ['box', box],
    ['callout', callout],
  ]) {
    await open(page, name);
    await caret(page, 'above');
    await page.evaluate(() => selectBlock(card));
    await press(page, 'Tab');
    assert.deepEqual(await tree(page), [
      'above',
      ...whole.slice(1, -1).map(line => `  ${line}`),
      'below',
    ]);
    await press(page, 'Shift+Tab');
    assert.deepEqual(await tree(page), whole);
    // A line after it stays outside.
    await page.evaluate(() => selectBlock(card));
    await press(page, `${mod}+Alt+d`);
    assert.deepEqual(await tree(page), [
      ...whole.slice(0, -1),
      'divider: ',
      'below',
    ]);
  }
});

// The handle beside a block did not show for the mouse of the test in WebKit.
if (!isWebKit) {
  await check(
    'the button for a new line adds it below the view',
    async page => {
      await open(page, 'box');
      const { x, y } = await page.locator('.box b').boundingBox();
      await page.mouse.move(x + 40, y + 60);
      await page.mouse.move(x + 5, y + 5, { steps: 4 });
      await page.getByLabel('Add block below').click();
      await settle(page);
      assert.deepEqual(await tree(page), [...box.slice(0, -1), '', 'below']);
    }
  );
}

await check(
  'a block that lost its line can be read and changed',
  async page => {
    await open(page, 'callout');
    await runTask(page, async () => {
      const update = stateOf();
      await start(false);
      await openNote({ update });
      window.note = store.getModelsByFlavour('affine:note')[0].id;
    });
    await page.evaluate(() =>
      store.moveBlocks([store.getModelById(card)], store.getModelById(note))
    );
    const result = await runTask(page, async () => {
      const update = stateOf();
      await start();
      await openNote({ update });
      const before = [doc.readCustomBlock(card), doc.customBlock(card)];
      doc.transact(() => {
        doc.updateCustomBlock(card, { props: { tone: 'warn' } });
        doc.updateCustomBlock(card, { text: 'mine' }, { replaceInvalid: true });
      });
      return [...before, doc.customBlock(card)];
    });
    const block = {
      flavour: 'org.example.cards:callout',
      text: '',
      props: { tone: 'info' },
    };
    assert.deepEqual(result, [
      { status: 'ready', block },
      block,
      { ...block, text: 'mine', props: { tone: 'warn' } },
    ]);
  }
);

await finish();
