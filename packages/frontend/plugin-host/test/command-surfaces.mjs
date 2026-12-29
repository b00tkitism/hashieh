// Plugin commands for several blocks, their state and groups in menus,
// commands added while running, shortcut conflicts, and reading, restoring and
// locating the selection. In real editors:
//   node test/command-surfaces.mjs [--webkit]
import assert from 'node:assert/strict';

import {
  calls,
  check,
  finish,
  last,
  line,
  mod,
  notice,
  select,
  settle,
} from './editor-page.mjs';

const surfaces = ['toolbar', 'mobile'];
const added = [
  ['all', { surfaces, multiple: true, write: true }],
  ['all-more', { surfaces: ['more'], multiple: true }],
  ['one', { surfaces }],
  ['image', { surfaces, multiple: true, flavours: ['affine:image'] }],
  ['table', { surfaces: ['toolbar'], flavours: ['affine:table'] }],
  ['toggle', { surfaces: ['toolbar'], group: 'style', order: 2 }],
  ['colour', { surfaces: ['toolbar', 'mobile'], group: 'style', order: 1 }],
  [
    'pick',
    { surfaces: ['slash', 'more'], group: 'My_group@', description: 'Second' },
  ],
].map(([name, editor]) => ({
  id: `targets.${name}`,
  title: `Do ${name}`,
  editor,
}));
/** Three paragraphs with a plugin that has more commands. */
const open = async (page, { mode = 'page', texts, commands = added } = {}) => {
  await page.evaluate(
    async ({ mode, texts, commands }) => {
      addNote('a', texts);
      activate('a');
      await start({ added: commands });
      window.left = await openEditor('a', 'left', mode);
      // The toolbar has to fit.
      left.closest('.pane').style.width = '1100px';
    },
    { mode, texts: texts ?? ['first', '👍 second', 'third'], commands }
  );
  await line(page, 'left').waitFor();
};
const selectAcross = async (page, blocks = 3) => {
  await line(page, 'left').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  for (let i = 1; i < blocks; i++) {
    await page.keyboard.press('Shift+ArrowDown');
  }
  await page.waitForFunction(
    count => ctx.selection.getAll().length === count,
    blocks
  );
};
const toolbar = page => page.locator('editor-toolbar');
const names = locator =>
  locator.evaluateAll(all => all.map(el => el.getAttribute('aria-label')));
const native = page =>
  page.evaluate(() =>
    document
      .querySelector('editor-host')
      .std.selection.value.map(item => item.toJSON())
  );
const read = page => page.evaluate(() => ctx.selection.getAll());
const typed = page => page.evaluate(() => textOf('a'));

await check('several blocks reach commands that take them', async page => {
  await open(page);
  await page.evaluate(() => showSheet());
  await selectAcross(page);
  const button = toolbar(page).getByLabel('Do all', { exact: true });
  await button.waitFor();
  assert.equal(await toolbar(page).getByLabel('Do one').count(), 0);
  await button.click();
  const targets = await last(page, 'all');
  assert.deepEqual(
    targets.map(({ id }) => id),
    await page.evaluate(() => blocks.a)
  );
  assert.deepEqual(
    targets.map(({ kind, selected }) => [kind, selected]),
    [
      ['text', 'irst'],
      ['text', '👍 second'],
      ['text', targets[2].selected],
    ]
  );
  await toolbar(page).getByLabel('More').first().click();
  await page.locator('[data-testid="extension-targets-all-more"]').click();
  assert.equal((await last(page, 'all-more')).length, 3);
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  const actions = page.locator('.ext-actions');
  assert.equal(await actions.getByText('Do one').count(), 0);
  await actions.getByRole('button', { name: 'Do all' }).click();
  await page.waitForFunction(() => calls.length === 3);
  assert.equal((await last(page, 'all')).length, 3);
});

await check('such a command gets one block as a list too', async page => {
  await open(page);
  await select(page, 'left', 0, 0, 3);
  await toolbar(page).getByLabel('Do all', { exact: true }).click();
  assert.deepEqual(
    (await last(page, 'all')).map(({ selected }) => selected),
    ['fir']
  );
  assert.deepEqual(
    await page.evaluate(() => {
      const at = ctx.selection.getAll();
      return [
        ctx.commands.available('mobile').map(({ id }) => id),
        ctx.commands
          .available('mobile', [{ ...at[0], revision: 'old' }])
          .map(({ id }) => id),
      ];
    }),
    [
      [
        'targets.text',
        'targets.write',
        'targets.all',
        'targets.one',
        'targets.colour',
      ],
      [],
    ]
  );
});

await check(
  'a read-only note offers no writes for several blocks',
  async page => {
    await open(page);
    await selectAcross(page);
    const ids = () =>
      page.evaluate(() => ctx.commands.available('mobile').map(({ id }) => id));
    assert.deepEqual(await ids(), ['targets.all']);
    await page.evaluate(() => views.page.setReadonly(true));
    assert.deepEqual(await ids(), []);
  }
);

await check('several elements of a canvas are not one block', async page => {
  await open(page, { mode: 'edgeless' });
  const ids = await page.evaluate(() => {
    const surface = stores.a.getModelsByFlavour('affine:surface')[0];
    const image = x =>
      stores.a.addBlock(
        'affine:image',
        { sourceId: 'missing', xywh: `[${x},0,60,60]`, width: 60, height: 60 },
        surface
      );
    return [
      image(0),
      image(100),
      surface.addElement({ type: 'shape', xywh: '[200,0,50,50]' }),
    ];
  });
  const choose = async indexes => {
    await page.evaluate(
      elements =>
        left
          .querySelector('affine-edgeless-root')
          .gfx.selection.set({ elements, editing: false }),
      indexes.map(i => ids[i])
    );
    await settle(page);
  };
  await choose([0, 1]);
  const button = name =>
    toolbar(page).getByLabel(`Do ${name}`, { exact: true });
  await button('all').waitFor();
  assert.equal(await button('one').count(), 0);
  await button('image').click();
  const targets = await last(page, 'image');
  assert.deepEqual(
    targets.map(({ id, kind, writable }) => [id, kind, writable]),
    ids.slice(0, 2).map(id => [id, 'canvas', true])
  );
  // The shape has no target, but the user selected two things.
  await choose([0, 2]);
  await button('all').waitFor();
  assert.equal(await button('one').count(), 0);
  await page.evaluate(id => {
    stores.a.getModelById(id).lock();
  }, ids[1]);
  await choose([0, 1]);
  await button('image').waitFor();
  assert.equal(await button('all').count(), 0);
  assert.deepEqual(
    (await read(page)).map(({ writable }) => writable),
    [true, false]
  );
  await choose([0]);
  await button('one').waitFor();
  const held = await read(page);
  await choose([]);
  await page.evaluate(held => ctx.selection.set(held), held);
  assert.deepEqual(await read(page), held);
  assert.equal((await native(page))[0].type, 'surface');
});

await check('a toggle is pressed as the selection says', async page => {
  await open(page, { texts: ['bold plain'] });
  await page.evaluate(() => {
    stores.a.getModelById(blocks.a[0]).text.format(0, 4, { bold: true });
    const isBold = at => {
      let index = 0;
      for (const { insert, attributes } of stores.a
        .getModelById(at.id)
        .text.toDelta()) {
        index += insert.length;
        if (at.offset < index) return !!attributes?.bold;
      }
      return false;
    };
    window.disabled = false;
    window.presenter = ctx.commands.present('targets.toggle', at => ({
      title: 'Strong',
      active: isBold(at),
      disabled,
    }));
    window.onCall = at => {
      const { id, offset, length } = at;
      stores.a.getModelById(id).text.format(offset, length, { bold: null });
    };
  });
  const button = toolbar(page).getByLabel('Strong');
  await select(page, 'left', 0, 5, 3);
  await button.and(page.locator('[aria-pressed=false]')).waitFor();
  await select(page, 'left', 0, 0, 3);
  await button.and(page.locator('[aria-pressed=true][active]')).waitFor();
  await button.click();
  await button.and(page.locator('[aria-pressed=false]')).waitFor();
  await page.evaluate(() => {
    window.disabled = true;
    presenter.refresh();
  });
  await button.and(page.locator('[disabled][aria-disabled=true]')).waitFor();
  const before = (await calls(page)).length;
  await button.evaluate(el => el.click());
  await settle(page);
  assert.equal((await calls(page)).length, before);
  await page.evaluate(() => presenter.dispose());
  await toolbar(page).getByLabel('Do toggle').waitFor();
});

await check('a command opens a menu of choices', async page => {
  await open(page);
  await page.evaluate(() => {
    showSheet();
    const items = [
      { id: 'red', title: 'Red', active: true },
      { id: 'blue', title: 'Blue' },
      { id: 'none', title: 'None', disabled: true },
    ];
    ctx.commands.present('targets.colour', () => ({ items }));
    ctx.commands.present('targets.pick', () => ({ items }));
  });
  const third = () => page.evaluate(() => calls.at(-1)[2]);
  await select(page, 'left', 0, 0, 5);
  // Groups stay together in the order that the manifest gives.
  const labels = await names(
    toolbar(page).locator(
      ['all', 'one', 'toggle', 'colour']
        .map(name => `[data-testid="extension-targets-${name}"]`)
        .join()
    )
  );
  assert.deepEqual(labels, ['Do all', 'Do one', 'Do colour', 'Do toggle']);
  await toolbar(page).getByRole('button', { name: 'Do colour' }).click();
  const blue = page.locator('[data-testid="extension-targets-colour-blue"]');
  await blue.waitFor();
  assert.equal(
    await page
      .locator('[data-testid="extension-targets-colour-red"]')
      .getAttribute('aria-pressed'),
    'true'
  );
  await blue.click();
  assert.equal((await last(page, 'colour')).selected, 'first');
  assert.equal(await third(), 'blue');
  await blue.waitFor({ state: 'hidden' });
  await toolbar(page).getByLabel('More').first().click();
  await page.getByText('Do pick: Blue').click();
  await last(page, 'pick');
  assert.equal(await third(), 'blue');
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  const group = page.getByRole('group', { name: 'Do colour' });
  assert(await group.getByRole('button', { name: 'None' }).isDisabled());
  await group.getByRole('button', { name: 'Red' }).click();
  await last(page, 'colour');
  assert.equal(await third(), 'red');
  // The slash menu has groups, a second line and menus of its own.
  await select(page, 'left', 2, 5, 0);
  await page.keyboard.type('/');
  const menu = page.locator('affine-slash-menu').first();
  const entry = menu.locator('icon-button').filter({ hasText: 'Do pick' });
  await entry.filter({ hasText: 'Second' }).waitFor();
  await entry.hover();
  const choice = page.locator('icon-button[text="Blue"]');
  await page.getByTestId('sub-menu-1').locator(choice).click();
  const chosen = () =>
    page.waitForFunction(
      () => calls.at(-1)[0] === 'pick' && calls.at(-1)[1].offset === 5
    );
  await chosen();
  assert.equal(await third(), 'blue');
  await page.evaluate(() => void (calls.length = 1));
  await select(page, 'left', 2, 5, 0);
  await page.keyboard.type('/do pick', { delay: 30 });
  await choice.click();
  await chosen();
  assert.equal(await third(), 'blue');
  assert.equal((await typed(page))[2], 'third');
});

await check(
  'a presenter that answers wrongly hides its command',
  async page => {
    await open(page);
    await select(page, 'left', 0, 0, 5);
    const offered = answer =>
      page.evaluate(answer => {
        const token = ctx.commands.present('targets.one', () =>
          answer === 'promise' ? Promise.resolve('x') : answer
        );
        const found = ctx.commands
          .available('toolbar')
          .find(({ id }) => id === 'targets.one');
        token.dispose();
        return found?.title;
      }, answer);
    assert.equal(await offered({ title: 'Fine' }), 'Fine');
    assert.equal(await offered({}), 'Do one');
    for (const wrong of [
      1,
      'promise',
      { title: 1 },
      { active: 'yes' },
      { items: {} },
      { items: [{ id: 'a' }] },
      {
        items: [
          { id: 'a', title: 'A' },
          { id: 'a', title: 'B' },
        ],
      },
    ]) {
      assert.equal(await offered(wrong), undefined, JSON.stringify(wrong));
    }
  }
);

await check('a selection of several blocks can be restored', async page => {
  await open(page);
  await selectAcross(page);
  const text = await read(page);
  const before = await native(page);
  const restore = held => page.evaluate(held => ctx.selection.set(held), held);
  await page.evaluate(() => ctx.selection.set([]));
  assert.deepEqual(await read(page), []);
  // As after a choice, which has had the focus.
  await page.evaluate(() => {
    window.answer = ctx.ui.quickPick(['one', 'two']);
  });
  await page.getByText('two', { exact: true }).click();
  assert.equal(await page.evaluate(() => answer), 'two');
  await restore(text);
  assert.deepEqual(await read(page), text);
  assert.deepEqual(await native(page), before);
  await page.waitForFunction(
    () => document.getSelection().toString().replaceAll(/\s/g, '').length > 10
  );
  // The user's next key replaces what is selected.
  await page.keyboard.type('X');
  await page.waitForFunction(
    () => stores.a.getModelsByFlavour('affine:paragraph').length === 1
  );
  await page.evaluate(() => stores.a.undo());
  await page.waitForFunction(() => textOf('a')[2] === 'third');
  // Whole blocks, starting with an emoji.
  const whole = await page.evaluate(() => {
    const at = { workspace: 'notes', doc: 'a', offset: -1, length: 0 };
    ctx.selection.set(blocks.a.slice(1).map(id => ({ ...at, id })));
    return ctx.selection.getAll();
  });
  assert.deepEqual(
    whole.map(({ kind, offset }) => [kind, offset]),
    [
      ['block', -1],
      ['block', -1],
    ]
  );
  await page.evaluate(() => ctx.selection.set([]));
  await restore(whole);
  await settle(page);
  assert.deepEqual(await read(page), whole);
});

await check('a selection with a wrong part is refused', async page => {
  await open(page);
  await selectAcross(page);
  const text = await read(page);
  const refuse = async (held, code) => {
    const found = await page.evaluate(held => {
      try {
        ctx.selection.set(held);
        return 'accepted';
      } catch (error) {
        return error.code;
      }
    }, held);
    assert.equal(found, code, JSON.stringify(held));
    assert.deepEqual(await read(page), text);
  };
  const [first, second, third] = text;
  const block = { ...second, kind: 'block', offset: -1, length: 0 };
  await refuse([first, third], 'invalid');
  await refuse([third, second, first], 'invalid');
  await refuse([first, first], 'invalid');
  await refuse([{ ...first, length: 1 }, second, third], 'invalid');
  await refuse([first, block], 'invalid');
  await refuse([block, first], 'invalid');
  await refuse(
    [block, { ...block, id: first.id, revision: undefined, kind: 'canvas' }],
    'invalid'
  );
  await refuse({ ...block, kind: 'cell' }, 'invalid');
  await refuse({ ...block, kind: 'image' }, 'invalid');
  // Between the two halves of an emoji.
  await refuse({ ...second, offset: 1, length: 0 }, 'invalid');
  await refuse({ ...second, offset: 0, length: 1 }, 'invalid');
  await refuse({ ...second, offset: 90, length: 0 }, 'invalid');
  await refuse({ ...second, doc: 'other' }, 'stale');
  await refuse({ ...second, revision: 'old' }, 'stale');
  await page.evaluate(() =>
    remote('a', 1, block => block.get('prop:text').insert(0, 'x'))
  );
  const code = await page.evaluate(held => {
    try {
      ctx.selection.set(held);
    } catch (error) {
      return error.code;
    }
  }, second);
  assert.equal(code, 'stale');
});

await check('images and cells are selections too', async page => {
  await open(page);
  const { image, table, database } = await page.evaluate(async () => ({
    image: await addLoadedImage('a'),
    table: addTable('a'),
    database: addDatabase('a'),
  }));
  await line(page, 'left').click();
  await page.locator(`[data-block-id="${image}"] img`).first().click();
  await page.waitForFunction(() => ctx.selection.get()?.kind === 'image');
  const held = await read(page);
  assert.deepEqual(
    held.map(({ id, offset, flavour }) => [id, offset, flavour]),
    [[image, -1, 'affine:image']]
  );
  await line(page, 'left').click();
  await page.locator('affine-table-cell v-line').first().click();
  await page.locator('affine-table-cell v-line').first().dblclick();
  await settle(page);
  await page.waitForFunction(() => ctx.selection.get()?.kind === 'cell');
  await page.keyboard.press('Home');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await toolbar(page).getByLabel('Do table').waitFor();
  // Only commands that name the table expect one of its cells.
  assert.equal(await toolbar(page).getByLabel('Do one').count(), 0);
  const cell = await page.evaluate(() => ctx.selection.get());
  assert.deepEqual(
    [cell.id, cell.kind, cell.offset, cell.selected],
    [table, 'cell', -1, 'one']
  );
  // The note covers it here, without the styles of the app.
  // The toolbar draws the new selection in the next frame.
  await settle(page);
  await toolbar(page)
    .getByLabel('Do table')
    .evaluate(el => el.click());
  assert.equal((await last(page, 'table')).selected, 'one');
  const row = page.locator('affine-database v-line').last();
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await page.waitForFunction(id => ctx.selection.get()?.id === id, database);
  await page.keyboard.press('Enter');
  await settle(page);
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowRight');
  await page.waitForFunction(() => ctx.selection.get()?.selected === 'a');
  await page.evaluate(held => ctx.selection.set(held), held);
  await settle(page);
  assert.deepEqual(await read(page), held);
});

await check('rectangles follow lines, blocks and directions', async page => {
  const long = 'word '.repeat(60).trim();
  await open(page, { texts: [long, 'שלום עולם', '', 'end'] });
  const rects = target =>
    page.evaluate(
      target =>
        ctx.selection.rects(target).map(({ x, y, width, height }) => ({
          x,
          y,
          width,
          height,
        })),
      target
    );
  const at = (index, offset, length) =>
    page.evaluate(
      ([index, offset, length]) => ({
        workspace: 'notes',
        doc: 'a',
        id: blocks.a[index],
        offset,
        length,
      }),
      [index, offset, length]
    );
  const wrapped = await rects(await at(0, 0, long.length));
  assert(wrapped.length > 1, 'one for each line');
  assert(wrapped.every(({ y }, i) => !i || y > wrapped[i - 1].y));
  // Bold text in a line is no line of its own.
  await page.evaluate(() =>
    stores.a.getModelById(blocks.a[0]).text.format(5, 4, { bold: true })
  );
  await settle(page);
  assert.equal((await rects(await at(0, 0, 20))).length, 1);
  const [caret] = await rects(await at(0, 3, 0));
  assert.equal(caret.width, 0);
  assert(caret.height > 8 && caret.x > wrapped[0].x);
  const [start] = await rects(await at(1, 0, 1));
  const [end] = await rects(await at(1, 8, 1));
  assert(start.x > end.x, 'right to left');
  const [empty] = await rects(await at(2, 0, 0));
  assert(empty.height > 8);
  assert.deepEqual(await rects(await at(3, 2, 9)), []);
  const [whole] = await rects(await at(3, -1, 0));
  assert(whole.width > 100);
  assert.deepEqual(await rects({ ...(await at(3, 0, 1)), doc: 'other' }), []);
  // What the user selected, without any argument.
  await page.evaluate(() =>
    ctx.selection.set(
      blocks.a.map(id => ({
        workspace: 'notes',
        doc: 'a',
        id,
        offset: -1,
        length: 0,
      }))
    )
  );
  assert.equal((await rects()).length, 4);
});

await check('added commands come and go in the palette', async page => {
  await open(page);
  const has = () =>
    page.evaluate(() =>
      registry.getAll().some(({ id }) => id === 'targets.template.1')
    );
  await page.evaluate(() => {
    window.ran = [];
    window.add = extra =>
      ctx.commands.add({
        id: 'targets.template.1',
        title: 'Template one',
        keybinding: '$mod+Shift+KeyQ',
        run: (...args) => void ran.push(args),
        ...extra,
      });
    window.token = add();
  });
  assert(await has());
  await page.evaluate(() => registry.get('targets.template.1').run());
  await line(page, 'left').click();
  await page.keyboard.press(`${mod}+Shift+Q`);
  await page.waitForFunction(() => ran.length === 2);
  const refusal = extra =>
    page.evaluate(extra => {
      try {
        add(extra).dispose();
        return 'accepted';
      } catch (error) {
        return error.code;
      }
    }, extra);
  assert.equal(await refusal({}), 'conflict');
  assert.equal(await refusal({ id: 'other.x' }), 'invalid');
  assert.equal(await refusal({ id: 'targets.' }), 'invalid');
  assert.equal(await refusal({ id: 'targets.y', title: '' }), 'invalid');
  assert.equal(await refusal({ id: 'targets.y', titel: 'x' }), 'invalid');
  assert.equal(await refusal({ id: 'targets.y', run: null }), 'invalid');
  assert.equal(
    await refusal({ id: 'targets.y', menus: ['doc.menu'] }),
    'invalid'
  );
  assert.equal(
    await refusal({
      id: 'targets.y',
      editor: { surfaces: ['toolbar', 'more'] },
    }),
    'invalid'
  );
  await page.evaluate(() => token.dispose());
  assert(!(await has()));
  await page.keyboard.press(`${mod}+Shift+Q`);
  await settle(page);
  assert.equal(await page.evaluate(() => ran.length), 2);
  // It can use the menus of the editor as well.
  await page.evaluate(() => {
    add({ editor: { surfaces: ['toolbar'], multiple: true } });
    ctx.commands.present('targets.template.1', at => `For ${at.length}`);
  });
  await selectAcross(page);
  await toolbar(page).getByLabel('For 3').click();
  await page.waitForFunction(() => ran.at(-1)?.[0]?.length === 3);
  // Stopping the plugin removes it.
  await page.evaluate(() => host.enable('org.example.targets', false));
  assert(!(await has()));
});

await check('one press runs one command', async page => {
  const twins = [
    { id: 'targets.k1', title: 'First', keybinding: '$mod+Shift+KeyQ' },
    { id: 'targets.k2', title: 'Second', keybinding: 'Shift+$mod+q' },
    {
      id: 'targets.k3',
      title: 'Bold',
      keybinding: '$mod+KeyB',
      editor: { surfaces: ['slash'], write: true },
    },
    { id: 'targets.k4', title: 'App', keybinding: 'Alt+Shift+KeyQ' },
    { id: 'targets.k5', title: 'Wrong', keybinding: 'Ctrl+Shift+KeyP' },
    { id: 'targets.k6', title: 'Chord', keybinding: '$mod+Shift+KeyQ KeyA' },
  ];
  await open(page, { commands: twins });
  await page.evaluate(() => {
    window.appRan = 0;
    addAppCommand({
      id: 'affine:own',
      label: 'Own command',
      icon: null,
      keyBinding: 'Alt+Shift+Q',
      run: () => void appRan++,
    });
  });
  const conflicts = () =>
    page.evaluate(() =>
      Object.fromEntries(
        host
          .commandsOf(host.entries.get('org.example.targets'))
          .filter(({ id }) => /\.k\d$/.test(id))
          .map(command => [
            command.title,
            host.shortcuts.conflict(command) ?? null,
          ])
      )
    );
  assert.deepEqual(await conflicts(), {
    First: null,
    Second: { with: 'plugin', title: 'First' },
    Bold: { with: 'app' },
    App: { with: 'app', title: 'Own command' },
    Wrong: null,
    Chord: { with: 'plugin', title: 'First' },
  });
  await select(page, 'left', 0, 0, 5);
  const ran = async key => {
    await page.evaluate(() => void (calls.length = 0));
    await page.keyboard.press(key);
    await settle(page);
    return (await calls(page)).map(([name]) => name);
  };
  assert.deepEqual(await ran(`${mod}+Shift+Q`), ['k1']);
  assert.deepEqual(await ran('Alt+Shift+Q'), []);
  assert.equal(await page.evaluate(() => appRan), 1);
  assert.deepEqual(await ran(`${mod}+B`), []);
  assert(
    await page.evaluate(
      () =>
        stores.a.getModelById(blocks.a[0]).text.toDelta()[0].attributes?.bold
    )
  );
  // The user's choice counts, also after a reload.
  const choose = (id, keys) =>
    page.evaluate(([id, keys]) => host.shortcuts.choose(id, keys), [id, keys]);
  await choose('targets.k2', '$mod+Shift+Q');
  assert.deepEqual((await conflicts()).First, {
    with: 'plugin',
    title: 'Second',
  });
  assert.deepEqual(await ran(`${mod}+Shift+Q`), ['k2']);
  await choose('targets.k2', 'F9');
  assert.deepEqual(await ran('F9'), ['k2']);
  assert.deepEqual(await ran(`${mod}+Shift+Q`), ['k1']);
  assert.equal(
    await page.evaluate(() => registry.get('targets.k2').keyBinding.binding),
    'F9'
  );
  await choose('targets.k1', null);
  assert.deepEqual(await ran(`${mod}+Shift+Q`), []);
  await choose('targets.k1', undefined);
  await choose('targets.k2', undefined);
  assert.deepEqual(await ran(`${mod}+Shift+Q`), ['k1']);
});

await check(
  'the editor does not answer to a key that ran a command',
  async page => {
    await open(page, {
      commands: [
        {
          id: 'targets.group',
          title: 'Group',
          keybinding: '$mod+G',
          editor: { surfaces: ['slash'], write: true },
        },
      ],
    });
    await select(page, 'left', 0, 0, 0);
    await page.evaluate(() => {
      window.seen = 0;
      document.addEventListener('keydown', ({ key }) => {
        if (key === 'g') seen++;
      });
    });
    await page.keyboard.press(`${mod}+g`);
    await last(page, 'group');
    assert.equal(await page.evaluate(() => seen), 0);
  }
);

await check(
  'the menu shows the title until the plugin has started',
  async page => {
    await page.evaluate(async added => {
      addNote('a');
      activate('a');
      window.onActivate = () => {
        ctx.commands.present('targets.one', () => false);
      };
      await start({ lazy: true, added });
      await openEditor('a', 'left');
    }, added);
    await line(page, 'left').click();
    const offered = () =>
      page.evaluate(() => {
        const at = bridge.host.actions.read();
        return host.actions
          .forTargets(at, 'toolbar')
          .some(({ id }) => id === 'targets.one');
      });
    await page.waitForFunction(() => bridge.host.actions.read().length === 1);
    assert(await offered());
    // Even then, the presenter decides before the handler runs.
    await page.evaluate(() =>
      bridge.run('targets.one', bridge.host.actions.read(), 'toolbar')
    );
    await notice(page, 'Action unavailable');
    assert.deepEqual(await calls(page), []);
    assert(!(await offered()));
  }
);

await finish();
