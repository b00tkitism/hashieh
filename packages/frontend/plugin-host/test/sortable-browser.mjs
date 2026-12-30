// ctx.ui.sortable and ctx.ui.controls.virtualList in a browser: mouse, finger
// and keyboard, left to right and right to left. Add --webkit for the other
// engine, where a finger can only be imitated with pointer events.
import assert from 'node:assert/strict';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

import { script, styles } from './ui-bundle.mjs';

const isWebKit = process.argv.includes('--webkit');
const browser = await (isWebKit ? webkit : chromium).launch();
const only = process.env.BA_ONLY ?? '';
const failures = [];
async function check(name, run, options = {}) {
  if (!name.includes(only)) {
    return;
  }
  const context = await browser.newContext({
    viewport: { width: 1000, height: 700 },
    ...options,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(isWebKit ? 20_000 : 8000);
  const errors = [];
  page.on('pageerror', error => {
    if (!String(error).includes('ResizeObserver loop')) {
      errors.push(String(error));
    }
  });
  try {
    await page.route('**/*', route =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body></body>',
      })
    );
    await page.goto('http://localhost/');
    for (const content of styles) {
      await page.addStyleTag({ content });
    }
    await page.addScriptTag({ content: script });
    await run(page, context);
    assert.deepEqual(errors, []);
    console.log('ok', name);
  } catch (error) {
    failures.push(name);
    console.error('not ok', name, error, errors);
  } finally {
    await context.close();
  }
}

/** A board in a panel, drawn again by the plugin after each move. */
const board = (page, { dir = 'ltr', horizontal = false, handle } = {}) =>
  page.evaluate(
    ({ dir, horizontal, handle }) => {
      window.moves = [];
      window.clicks = [];
      window.closed = false;
      window.data = { todo: ['a', 'b', 'c'], done: ['d'] };
      const style = document.createElement('style');
      style.textContent = `
        .board { display: flex; gap: 24px; ${horizontal ? 'flex-direction: column;' : ''} }
        .board ul { list-style: none; margin: 0; padding: 8px; min-width: 160px; min-height: 60px;
          display: flex; flex-direction: ${horizontal ? 'row' : 'column'}; gap: 8px; border: 1px solid #ccc }
        .board li { padding: 14px; min-width: 60px; border: 1px solid #888 }
        .grip { display: inline-block; width: 44px; height: 44px }`;
      document.head.append(style);
      ui.openPanel('Board', el => {
        const root = document.createElement('div');
        root.className = 'board';
        root.dir = dir;
        const lists = {};
        const draw = () => {
          for (const [name, ids] of Object.entries(data)) {
            lists[name].replaceChildren(
              ...ids.map(id => {
                const item = document.createElement('li');
                item.dataset.sortId = id;
                item.innerHTML =
                  (handle ? '<span class="grip">=</span>' : '') +
                  `<span>Card ${id}</span>`;
                item.onclick = () => clicks.push(id);
                return item;
              })
            );
          }
        };
        for (const name of Object.keys(data)) {
          lists[name] = document.createElement('ul');
          lists[name].id = name;
          lists[name].setAttribute('aria-label', name);
          root.append(lists[name]);
          ui.sortable(lists[name], {
            items: 'li',
            group: 'board',
            handle: handle ? '.grip' : undefined,
            orientation: horizontal ? 'horizontal' : 'vertical',
            onMove(id, to) {
              moves.push([id, to.container, to.before ?? null]);
              for (const ids of Object.values(data)) {
                const index = ids.indexOf(id);
                if (index >= 0) ids.splice(index, 1);
              }
              const ids = data[to.container];
              ids.splice(
                to.before ? ids.indexOf(to.before) : ids.length,
                0,
                id
              );
              draw();
            },
          });
        }
        window.draw = draw;
        draw();
        el.append(root);
        return { dispose: () => (window.closed = true) };
      });
    },
    { dir, horizontal, handle }
  );
const item = (page, id) => page.locator(`li[data-sort-id="${id}"]`);
const middle = async (page, id) => {
  const box = await item(page, id).boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};
const state = page =>
  page.evaluate(() => ({
    data,
    moves,
    preview: document.querySelectorAll('.ext-sort-preview').length,
    marks: document.querySelectorAll('[data-ext-drop]').length,
  }));

await check('a card moves by mouse to another column', async page => {
  await board(page);
  await page.waitForTimeout(300);
  const from = await middle(page, 'a');
  const to = await middle(page, 'd');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.box.y + 4, { steps: 8 });
  await page.waitForTimeout(100);
  const during = await state(page);
  assert.equal(during.preview, 1);
  assert.equal(during.marks, 1);
  assert.equal(await item(page, 'd').getAttribute('data-ext-drop'), 'before');
  // The host shows where it would go and moves nothing.
  assert.deepEqual(during.data.todo, ['a', 'b', 'c']);
  // The copy follows the pointer, above the panel.
  const copy = await page.locator('.ext-sort-preview').boundingBox();
  assert(Math.abs(copy.x - (from.box.x + to.x - from.x)) < 4, `${copy.x}`);
  await page.mouse.up();
  await page.waitForTimeout(100);
  const after = await state(page);
  assert.deepEqual(after.moves, [['a', 'done', 'd']]);
  assert.deepEqual([after.preview, after.marks], [0, 0]);
  assert.deepEqual(await page.evaluate(() => clicks), []);
  assert.equal(
    await page.evaluate(() => document.activeElement.dataset.sortId),
    'a'
  );
  // A click is still a click.
  await item(page, 'b').click();
  assert.deepEqual(await page.evaluate(() => clicks), ['b']);
});

await check('Escape cancels a drag and leaves the panel open', async page => {
  await board(page);
  await page.waitForTimeout(300);
  const from = await middle(page, 'a');
  const to = await middle(page, 'c');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y + 10, { steps: 5 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.waitForTimeout(100);
  const after = await state(page);
  assert.deepEqual(after.moves, []);
  assert.deepEqual([after.preview, after.marks], [0, 0]);
  assert.equal(await page.evaluate(() => closed), false);
  await item(page, 'a').focus();
  await page.keyboard.press(' ');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  assert.deepEqual((await state(page)).moves, []);
  assert.equal(await page.evaluate(() => closed), false);
  await page.keyboard.press(' ');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press(' ');
  await page.waitForTimeout(100);
  assert.deepEqual((await state(page)).data.todo, ['b', 'a', 'c']);
});

await check('a row moves right to left by mouse and keys', async page => {
  await board(page, { dir: 'rtl', horizontal: true });
  await page.waitForTimeout(300);
  const a = await middle(page, 'a');
  const c = await middle(page, 'c');
  assert(a.x > c.x, 'the row does not run right to left');
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  // Left of the middle of the last card: after it.
  await page.mouse.move(c.box.x + 4, c.y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  assert.deepEqual((await state(page)).data.todo, ['b', 'c', 'a']);
  await item(page, 'a').focus();
  await page.keyboard.press(' ');
  // Right is back towards the start.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  const { data } = await state(page);
  assert.deepEqual(data, { todo: ['b', 'c'], done: ['d', 'a'] });
});

/** A finger on the screen, as the engine can give it. */
async function finger(page, context) {
  if (!isWebKit) {
    const session = await context.newCDPSession(page);
    const send = (type, x, y) =>
      session.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
      });
    return {
      down: (x, y) => send('touchStart', x, y),
      move: (x, y) => send('touchMove', x, y),
      up: () => send('touchEnd'),
    };
  }
  let at;
  let last;
  const send = (type, x, y) => {
    last = [x, y];
    return page.evaluate(
      ([type, x, y, start]) => {
        const target = document.elementFromPoint(...start);
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 7,
            pointerType: 'touch',
            isPrimary: true,
            button: 0,
            clientX: x,
            clientY: y,
          })
        );
      },
      [type, x, y, at]
    );
  };
  return {
    down: (x, y) => {
      at = [x, y];
      return send('pointerdown', x, y);
    },
    move: (x, y) => send('pointermove', x, y),
    up: () => send('pointerup', ...last),
  };
}
const slide = async (hand, from, to) => {
  for (let step = 1; step <= 6; step++) {
    await hand.move(
      from.x + ((to.x - from.x) * step) / 6,
      from.y + ((to.y - from.y) * step) / 6
    );
  }
};
const touch = {
  viewport: { width: 420, height: 740 },
  hasTouch: true,
  ...(isWebKit ? {} : { isMobile: true }),
};

if (!isWebKit) {
  await check(
    'a card moves by a finger that rests on it first',
    async (page, context) => {
      await board(page);
      await page.waitForTimeout(300);
      const hand = await finger(page, context);
      const from = await middle(page, 'a');
      const to = await middle(page, 'c');
      // A swipe is not a drag.
      await hand.down(from.x, from.y);
      await slide(hand, from, { x: from.x, y: from.y + 60 });
      await hand.up();
      await page.waitForTimeout(400);
      assert.deepEqual((await state(page)).moves, []);

      await hand.down(from.x, from.y);
      await page.waitForTimeout(450);
      assert.equal((await state(page)).preview, 1);
      await slide(hand, from, { x: to.x, y: to.y + 10 });
      await hand.up();
      await page.waitForTimeout(200);
      const after = await state(page);
      assert.deepEqual(after.data.todo, ['b', 'c', 'a']);
      assert.deepEqual([after.preview, after.marks], [0, 0]);
    },
    touch
  );
  await check(
    'a card moves by a finger on its handle at once',
    async (page, context) => {
      await board(page, { handle: true });
      await page.waitForTimeout(300);
      const hand = await finger(page, context);
      const grip = await item(page, 'a').locator('.grip').boundingBox();
      const from = {
        x: grip.x + grip.width / 2,
        y: grip.y + grip.height / 2,
      };
      const to = await middle(page, 'd');
      await hand.down(from.x, from.y);
      await slide(hand, from, { x: to.x, y: to.box.y + to.box.height - 2 });
      await hand.up();
      await page.waitForTimeout(200);
      assert.deepEqual((await state(page)).moves, [['a', 'done', null]]);
    },
    touch
  );
  for (const handle of [false, true])
    for (const when of ['rests', 'has moved', 'moves'])
      await check(
        `a card stays under the finger when others change the list while it ${when}${handle ? ', by its handle' : ''}`,
        async (page, context) => {
          await board(page, { handle });
          // The page around the board could scroll instead.
          await page.evaluate(() => {
            document.querySelector('.board').style.paddingBottom = '2000px';
          });
          await page.waitForTimeout(300);
          const hand = await finger(page, context);
          const grip = item(page, 'a').locator(handle ? '.grip' : 'span');
          const box = await grip.boundingBox();
          const from = { x: box.x + 10, y: box.y + 10 };
          const near = { x: from.x, y: from.y + 20 };
          const add = () =>
            page.evaluate(() => {
              data.todo.push(`new ${data.todo.length}`);
              draw();
            });
          await hand.down(from.x, from.y);
          if (when === 'rests') await add();
          if (!handle) await page.waitForTimeout(450);
          if (when !== 'rests') {
            await slide(hand, from, near);
            await add();
            await page.waitForTimeout(50);
          }
          const to = await middle(page, 'c');
          for (let step = 1; step <= 6; step++) {
            await hand.move(from.x, near.y + ((to.y - near.y) * step) / 6);
            if (when === 'moves') await add();
          }
          await hand.move(from.x, to.y + 10);
          await page.waitForTimeout(50);
          assert.equal((await state(page)).preview, 1);
          await hand.up();
          await page.waitForTimeout(200);
          const after = await state(page);
          assert.deepEqual(after.moves, [['a', 'todo', 'new 3']]);
          assert.deepEqual([after.preview, after.marks], [0, 0]);
        },
        touch
      );
}

/** Columns that move, each holding cards that move. One group makes a tree. */
const nested = (page, { tree = false } = {}) =>
  page.evaluate(
    ({ tree }) => {
      window.moves = [];
      const style = document.createElement('style');
      style.textContent = `
        ul { list-style: none; margin: 0; padding: 8px; display: flex; gap: 8px; border: 1px solid #ccc }
        #columns { flex-direction: ${tree ? 'column' : 'row'} }
        li > ul { flex-direction: column; min-height: 40px }
        li { padding: 14px; min-width: 120px; border: 1px solid #888 }`;
      document.head.append(style);
      const add = (parent, tag, id) => {
        const node = document.createElement(tag);
        parent.append(node);
        if (id) node.dataset.sortId = id;
        return node;
      };
      const sortable = (list, group, orientation) =>
        ui.sortable(list, {
          items: 'li',
          group,
          orientation,
          onMove: (id, to) => {
            moves.push([id, to.container, to.before ?? null]);
          },
        });
      const columns = add(document.body, 'ul');
      columns.id = 'columns';
      for (const name of ['one', 'two', 'three']) {
        const column = add(columns, 'li', name);
        add(column, 'span').textContent = name;
        const cards = add(column, 'ul');
        cards.id = `${name}-cards`;
        for (const number of [1, 2]) {
          add(cards, 'li', name + number).textContent = name + number;
        }
        sortable(cards, tree ? 'tree' : 'cards');
      }
      if (tree) sortable(columns, 'tree');
      else sortable(columns, 'columns', 'horizontal');
    },
    { tree }
  );

await check('a column with cards that move moves as one item', async page => {
  await nested(page);
  const grip = await page.locator('[data-sort-id="one"] > span').boundingBox();
  const last = await page.locator('[data-sort-id="three"]').boundingBox();
  await page.mouse.move(grip.x + 4, grip.y + 4);
  await page.mouse.down();
  // Past the last column, and then over where the copy of its cards is.
  await page.mouse.move(last.x + last.width - 4, last.y + 70, { steps: 8 });
  await page.waitForTimeout(200);
  const marks = await page.evaluate(() =>
    [...document.querySelectorAll('[data-ext-drop]')].map(node => [
      node.dataset.sortId ?? node.textContent,
      node.dataset.extDrop,
      !!node.closest('.ext-sort-preview'),
    ])
  );
  assert.deepEqual(marks, [['three', 'after', false]]);
  await page.mouse.up();
  await page.waitForTimeout(100);
  assert.deepEqual(await page.evaluate(() => moves), [
    ['one', 'columns', null],
  ]);
});

await check('an item of a tree cannot be dropped into itself', async page => {
  await nested(page, { tree: true });
  const grip = await page.locator('[data-sort-id="one"] > span').boundingBox();
  const child = await page.locator('[data-sort-id="one2"]').boundingBox();
  await page.mouse.move(grip.x + 4, grip.y + 4);
  await page.mouse.down();
  await page.mouse.move(child.x + 20, child.y + child.height - 4, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  const moves = await page.evaluate(() => moves);
  assert(
    moves.every(([, container]) => container !== 'one-cards'),
    JSON.stringify(moves)
  );
});

await check('a long list draws and measures only what shows', async page => {
  await page.evaluate(() => {
    ui.openPanel('Rows', el => {
      window.list = ui.controls.virtualList({
        label: 'Rows',
        count: 10_000,
        estimateSize: 30,
        render: index => {
          const row = document.createElement('div');
          row.textContent = `Row ${index}`;
          row.style.height = index % 3 ? '24px' : '60px';
          return row;
        },
      });
      list.style.height = '300px';
      el.append(list);
      return { dispose() {} };
    });
  });
  await page.waitForTimeout(300);
  const rows = () =>
    page.evaluate(() => {
      const view = list.getBoundingClientRect();
      const all = [...list.querySelectorAll('[role=listitem]')];
      const boxes = all.map(row => row.getBoundingClientRect());
      return {
        count: all.length,
        first: all
          .filter((_, i) => boxes[i].bottom > view.top + 1)
          .map(row => row.textContent)[0],
        // No row lies on another.
        overlaps: boxes.filter(
          (box, i) => i && box.top < boxes[i - 1].bottom - 1
        ).length,
      };
    });
  let at = await rows();
  assert(at.count < 30, `${at.count} rows`);
  assert.deepEqual([at.first, at.overlaps], ['Row 0', 0]);
  await page.evaluate(() => list.scrollToIndex(7000));
  await page.waitForTimeout(100);
  at = await rows();
  assert.deepEqual([at.first, at.overlaps], ['Row 7000', 0]);
  assert(at.count < 30, `${at.count} rows`);
  await page.locator('.ext-virtual').hover();
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(300);
  at = await rows();
  assert.equal(at.overlaps, 0);
  assert(Number(at.first.slice(4)) < 7000, at.first);
  await page.evaluate(() => list.scrollToIndex(9999));
  await page.waitForTimeout(100);
  assert.equal(
    await page.getByRole('listitem').filter({ hasText: 'Row 9999' }).count(),
    1
  );
});

await check('typing goes on in a row that is drawn anew', async page => {
  await page.evaluate(() => {
    ui.openPanel('Fields', el => {
      const data = [{}, { text: '', number: '', email: '', edit: '' }];
      const list = ui.controls.virtualList({
        count: 2,
        estimateSize: 40,
        render: index => {
          const row = document.createElement('div');
          for (const key of ['text', 'number', 'email', 'edit']) {
            const edit = key === 'edit';
            const field = document.createElement(edit ? 'div' : 'input');
            if (edit) {
              field.contentEditable = 'true';
              field.textContent = data[index][key] ?? '';
            } else {
              field.type = key;
              field.defaultValue = data[index][key] ?? '';
            }
            field.dataset.k = key + index;
            field.oninput = () => {
              data[index][key] = edit ? field.textContent : field.value;
              list.update();
            };
            row.append(field);
          }
          return row;
        },
      });
      el.append(list);
      window.data = data;
      return { dispose() {} };
    });
  });
  const typed = { text: 'hello', number: '123', email: 'ab', edit: 'word' };
  for (const [key, text] of Object.entries(typed)) {
    await page.locator(`[data-k=${key}1]`).click();
    await page.keyboard.type(text);
  }
  assert.deepEqual(await page.evaluate(() => data[1]), typed);
  // In the middle of a text too.
  await page.locator('[data-k=text1]').focus();
  await page.evaluate(() => document.activeElement.setSelectionRange(2, 2));
  await page.keyboard.type('XY');
  assert.equal(await page.evaluate(() => data[1].text), 'heXYllo');
});

/**
 * A list of rows of fields and a button, which saves as a plugin would and
 * draws the list again. `window.data` is what was stored.
 */
const form = (page, fields, when, shadow = false) =>
  page.evaluate(
    ([fields, when, shadow]) => {
      ui.openPanel('Form', el => {
        const data = [0, 1].map(() => ({}));
        window.data = data;
        window.clicks = 0;
        window.drawn = 0;
        const list = ui.controls.virtualList({
          count: 2,
          estimateSize: 40,
          render: index => {
            window.drawn++;
            const row = document.createElement('div');
            for (const [key, type] of Object.entries(fields)) {
              const edit = type === 'edit';
              let field;
              if (type === 'control') {
                field = ui.controls.date(key, { value: data[index][key] });
              } else {
                field = document.createElement(edit ? 'div' : 'input');
                if (edit) {
                  field.contentEditable = 'true';
                  field.textContent = data[index][key] ?? '';
                } else {
                  field.type = type;
                  field.defaultValue = data[index][key] ?? '';
                }
              }
              field.dataset.k = key + index;
              const save = () => {
                data[index][key] = edit ? field.textContent : field.value;
                list.update();
              };
              if (when === 'later') {
                field.onchange = async () => {
                  await Promise.resolve();
                  save();
                };
              } else {
                field['on' + when] = save;
              }
              row.append(field);
            }
            const button = document.createElement('button');
            button.textContent = 'Add';
            button.dataset.k = 'add' + index;
            button.onclick = () => window.clicks++;
            row.append(button);
            return row;
          },
        });
        window.list = list;
        if (shadow) {
          const host = document.createElement('div');
          host.attachShadow({ mode: 'open' }).append(list);
          el.append(host);
        } else {
          el.append(list);
        }
        return { dispose() {} };
      });
    },
    [fields, when, shadow]
  );
const focusedKey = page =>
  page.evaluate(() => {
    let element = document.activeElement;
    while (element?.shadowRoot) element = element.shadowRoot.activeElement;
    return element?.dataset.k ?? element?.tagName;
  });
const stored = page => page.evaluate(() => window.data[1]);
/** Leave the list, and wait until the last press in it is over. */
const leaveList = async page => {
  await page.evaluate(() => document.activeElement.blur());
  await page.waitForTimeout(600);
};

for (const when of ['change', 'blur', 'later']) {
  await check(`leaving a field that saves on ${when}`, async page => {
    await form(page, { a: 'text', b: 'text', c: 'text' }, when);
    await page.locator('[data-k=a1]').click();
    await page.keyboard.type('one');
    await page.keyboard.press('Tab');
    await page.waitForTimeout(50);
    assert.equal(await focusedKey(page), 'b1');
    await page.keyboard.type('two');
    await page.locator('[data-k=c1]').click();
    await page.waitForTimeout(50);
    assert.equal(await focusedKey(page), 'c1');
    await page.keyboard.type('three');
    // A button of the row is pressed for a while, and still clicked.
    await page.locator('[data-k=add1]').click({ delay: 80 });
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => window.clicks), 1);
    assert.deepEqual(await stored(page), { a: 'one', b: 'two', c: 'three' });
  });
}

await check(
  'a date that is typed in a row that saves on change',
  async page => {
    await form(page, { due: 'control', other: 'text' }, 'change');
    await page.locator('[data-k=due1]').focus();
    await page.keyboard.type('12242026');
    // The engines order the parts of a date as the language does, and some
    // have no parts to type into.
    if (!isWebKit) {
      assert.deepEqual(await stored(page), { due: '2026-12-24' });
      // The row is drawn once the focus and the last key have left it.
      await page.waitForTimeout(600);
      const before = await page.evaluate(() => window.drawn);
      for (const key of ['other1', 'add1']) {
        await page.locator(`[data-k=${key}]`).focus();
        await page.waitForTimeout(50);
        assert.equal(await page.evaluate(() => window.drawn), before);
        assert.equal(await focusedKey(page), key);
      }
      await page.locator('[data-k=add0]').focus();
      await page.waitForTimeout(50);
      assert((await page.evaluate(() => window.drawn)) > before);
      assert.equal(await focusedKey(page), 'add0');
      assert.equal(
        await page.locator('[data-k=due1]').inputValue(),
        '2026-12-24'
      );
    }
  }
);

await check('a correction in the middle of a field', async page => {
  await form(
    page,
    { email: 'email', number: 'number', edit: 'edit', text: 'text' },
    'input'
  );
  for (const [key, first, second, third] of [
    ['email', 'abcd', 'a78bcd', 'a78bcd'],
    ['number', '1234', '178234', '178234'],
    ['edit', 'abcd', 'a78bcd', 'a78bcd'],
    ['text', 'abcd', 'a78bcd', 'a78bcd'],
  ]) {
    await page.locator(`[data-k=${key}1]`).focus();
    await page.keyboard.type(first);
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.type(second.slice(1, 3));
    assert.equal((await stored(page))[key], third, key);
  }
});

await check('Enter in a number field draws the list', async page => {
  await form(page, { n: 'number' }, 'change');
  await page.locator('[data-k=n1]').focus();
  await page.keyboard.type('42');
  const before = await page.evaluate(() => window.drawn);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(50);
  assert((await page.evaluate(() => window.drawn)) > before);
  assert.equal(await focusedKey(page), 'n1');
  await page.keyboard.type('3');
  await page.keyboard.press('Enter');
  assert.deepEqual(await stored(page), { n: '423' });
});

await check('a list in a shadow root keeps the focus', async page => {
  await form(page, { a: 'text', b: 'edit' }, 'input', true);
  await page.locator('[data-k=a1]').click();
  await page.keyboard.type('typed');
  assert.equal(await focusedKey(page), 'a1');
  await page.locator('[data-k=b1]').click();
  await page.keyboard.type('abcd');
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('78');
  assert.deepEqual(await stored(page), { a: 'typed', b: 'a78bcd' });
});

await check('tabs in a shadow root keep the focus', async page => {
  await page.evaluate(() => {
    ui.openPanel('Tabs', el => {
      const tabs = ids =>
        ids.map(id => ({ id, label: id, content: () => new Text(id) }));
      const bar = ui.controls.tabs('Views', tabs(['one', 'two']));
      const host = document.createElement('div');
      host.attachShadow({ mode: 'open' }).append(bar);
      el.append(host);
      window.again = () => bar.update(tabs(['two', 'one']));
      return { dispose() {} };
    });
  });
  await page.getByRole('tab', { name: 'one' }).click();
  await page.evaluate(() => window.again());
  assert.equal(
    await page.evaluate(
      () => document.activeElement.shadowRoot?.activeElement?.textContent
    ),
    'one'
  );
  await page.keyboard.press('ArrowLeft');
  assert.equal(
    await page.evaluate(
      () => document.activeElement.shadowRoot?.activeElement?.textContent
    ),
    'two'
  );
});

await check('a row added on leaving a field can be shown', async page => {
  await page.evaluate(() => {
    ui.openPanel('Adding', el => {
      const items = Array.from({ length: 100 }, (_, i) => `Item ${i}`);
      const list = ui.controls.virtualList({
        count: items.length,
        estimateSize: 40,
        render: index => {
          const field = document.createElement('input');
          field.value = items[index];
          field.dataset.k = 'item' + index;
          field.onchange = () => {
            items.push('New');
            list.update(items.length);
            list.scrollToIndex(items.length - 1);
          };
          return field;
        },
      });
      list.style.height = '200px';
      el.append(list);
      window.list = list;
      return { dispose() {} };
    });
  });
  await page.locator('[data-k=item0]').click();
  await page.keyboard.type('x');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('[data-k=item100]').count(), 1);
  assert.equal(await focusedKey(page), 'item1');
});

await check('a button of a row where a number is typed', async page => {
  await form(page, { n: 'number' }, 'input');
  await page.locator('[data-k=n1]').click();
  await page.keyboard.type('5');
  const before = await page.evaluate(() => window.drawn);
  await page.locator('[data-k=add1]').click({ delay: 80 });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.clicks), 1);
  await leaveList(page);
  assert((await page.evaluate(() => window.drawn)) > before);
});

await check(
  'an input method composes in a row that saves on input',
  async page => {
    // Only Chromium can be told to compose.
    if (isWebKit) return;
    await form(page, { a: 'text' }, 'input');
    await page.locator('[data-k=a1]').click();
    const ime = await page.context().newCDPSession(page);
    const compose = text =>
      ime.send('Input.imeSetComposition', {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    await compose('n');
    await compose('ni');
    const before = await page.evaluate(() => window.drawn);
    await ime.send('Input.insertText', { text: '你' });
    await page.waitForTimeout(50);
    await compose('hao');
    await ime.send('Input.insertText', { text: '好' });
    await page.waitForTimeout(50);
    assert.deepEqual(await stored(page), { a: '你好' });
    // The other row is drawn all the while.
    assert((await page.evaluate(() => window.drawn)) > before);
    assert.equal(await focusedKey(page), 'a1');
  }
);

/**
 * A list of items with a quantity field each, drawn again on leaving a field,
 * with the new count: an item at zero is removed and more than ten splits in two.
 * `window.asked` are the rows that were drawn although there is no item.
 */
const quantities = page =>
  page.evaluate(() => {
    ui.openPanel('Quantities', el => {
      const items = ['na', 'nb', 'nc'].map(name => ({ name, n: '' }));
      window.asked = [];
      const list = ui.controls.virtualList({
        count: items.length,
        estimateSize: 40,
        render: index => {
          const row = document.createElement('div');
          const item = items[index];
          if (!item) {
            window.asked.push(index);
            return row;
          }
          const field = document.createElement('input');
          field.type = 'number';
          field.defaultValue = item.n;
          field.dataset.k = item.name;
          // For a live total.
          field.oninput = () => {
            item.n = field.value;
            list.update();
          };
          field.onchange = () => {
            if (field.value === '0') {
              items.splice(index, 1);
            } else {
              items.push({ name: 'new', n: '' });
            }
            list.update(items.length);
            if (field.value === '99') list.scrollToIndex(items.length - 1);
          };
          const star = document.createElement('button');
          star.textContent = 'Star';
          star.dataset.k = 'star' + item.name;
          star.onclick = () => list.update();
          row.append(field, star);
          return row;
        },
      });
      el.append(list);
      window.list = list;
      return { dispose() {} };
    });
  });
const drawnRows = page =>
  page.evaluate(() =>
    [...window.list.querySelectorAll('input')].map(input => input.dataset.k)
  );

for (const [name, typed, leave, rows] of [
  ['an added row, on a button', '5', 'starna', ['na', 'nb', 'nc', 'new']],
  ['an added row, on Tab', '5', 'Tab', ['na', 'nb', 'nc', 'new']],
  ['a removed row, on Tab', '0', 'Tab', ['nb', 'nc']],
  ['a removed row, on a button', '0', 'starnb', ['nb', 'nc']],
]) {
  await check(`a second update keeps the new count of ${name}`, async page => {
    await quantities(page);
    await page.locator('[data-k=na]').click();
    await page.keyboard.type(typed);
    if (leave === 'Tab') {
      await page.keyboard.press('Tab');
    } else {
      await page.locator(`[data-k=${leave}]`).click({ delay: 80 });
    }
    // Without a key, the row that the user is in is not drawn anew yet.
    await leaveList(page);
    assert.deepEqual(await drawnRows(page), rows);
    assert.deepEqual(await page.evaluate(() => window.asked), []);
  });
}

await check('a row to show is not forgotten by a second update', async page => {
  await quantities(page);
  await page.evaluate(() => (window.list.style.height = '60px'));
  await page.locator('[data-k=na]').click();
  await page.keyboard.type('99');
  await page.locator('[data-k=starna]').click({ delay: 80 });
  await page.waitForTimeout(100);
  assert(await page.evaluate(() => window.list.scrollTop > 0));
});

await check(
  'a scroll before the delayed draw asks no removed row',
  async page => {
    await quantities(page);
    await page.locator('[data-k=na]').click();
    await page.keyboard.type('0');
    await page.evaluate(() => {
      const field = document.activeElement;
      // As a scroll between leaving the field and the draw does.
      field.addEventListener('change', () =>
        window.list.dispatchEvent(new Event('scroll'))
      );
    });
    await page.evaluate(() => (window.list.style.height = '30px'));
    await page.locator('[data-k=starnb]').focus();
    await page.waitForTimeout(100);
    assert.deepEqual(await page.evaluate(() => window.asked), []);
  }
);

/**
 * An editable note in each of two rows, saved on input. `window.data` is what
 * was stored of the first one.
 */
const notes = (
  page,
  read,
  write,
  initial = '',
  shadow = false,
  { editable = 'true', space = 'pre-wrap', redraw = true } = {}
) =>
  page.evaluate(
    ([read, write, initial, shadow, editable, space, redraw]) => {
      ui.openPanel('Notes', el => {
        const data = [initial, ''];
        window.data = data;
        const list = ui.controls.virtualList({
          count: 2,
          estimateSize: 60,
          render: index => {
            const note = document.createElement('div');
            note.contentEditable = editable;
            note.style.cssText = `white-space: ${space}; min-height: 2em`;
            note[write] = data[index];
            note.dataset.k = 'note' + index;
            note.oninput = () => {
              data[index] = note[read];
              if (redraw) list.update();
            };
            return note;
          },
        });
        if (shadow) {
          const host = document.createElement('div');
          host.attachShadow({ mode: 'open' }).append(list);
          el.append(host);
        } else {
          el.append(list);
        }
        return { dispose() {} };
      });
    },
    [read, write, initial, shadow, editable, space, redraw]
  );
const press = async (page, keys) => {
  for (const key of keys) {
    if (/^((Shift\+)?Enter|Backspace|Home|End|Arrow\w+)$/.test(key)) {
      await page.keyboard.press(key);
    } else {
      await page.keyboard.type(key);
    }
    await page.waitForTimeout(20);
  }
};

for (const [name, keys, html] of [
  ['at the end', ['ab', 'Enter', 'cd'], 'ab<div>cd</div>'],
  ['twice', ['a', 'Enter', 'Enter', 'b'], 'a<div><br></div><div>b</div>'],
  [
    'in the middle of a line',
    ['abcd', 'Home', 'ArrowRight', 'ArrowRight', 'Enter', 'XY'],
    'ab<div>XYcd</div>',
  ],
  [
    'and back to the line before',
    ['ab', 'Enter', 'cd', 'ArrowUp', 'End', 'ef'],
    'abef<div>cd</div>',
  ],
]) {
  await check(`Enter ${name} in an editable note starts a line`, async page => {
    await notes(page, 'innerHTML', 'innerHTML');
    await page.locator('[data-k=note0]').click();
    await press(page, keys);
    assert.equal(await page.evaluate(() => window.data[0]), html);
  });
}

await check('a line break and a list item in an editable note', async page => {
  await notes(page, 'innerHTML', 'innerHTML', '<ul><li>one</li></ul>');
  await page.locator('[data-k=note0] li').click();
  await press(page, ['End', 'Enter', 'two', 'Shift+Enter', 'three']);
  assert.equal(
    await page.evaluate(() => window.data[0]),
    '<ul><li>one</li><li>two\nthree</li></ul>'
  );
});

await check('Enter in an editable note in a shadow root', async page => {
  await notes(page, 'innerHTML', 'innerHTML', '', true);
  await page.locator('[data-k=note0]').click();
  await press(page, [
    'abcd',
    'Home',
    'ArrowRight',
    'ArrowRight',
    'Enter',
    'XY',
  ]);
  await page.locator('[data-k=note1]').click();
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.data[0]), 'ab<div>XYcd</div>');
});

// A plugin that keeps the text of the lines, not their markup.
for (const write of ['innerText', 'textContent']) {
  await check(`a new line goes on in a note set as ${write}`, async page => {
    await notes(page, 'innerText', write);
    await page.locator('[data-k=note0]').click();
    await press(page, ['ab', 'Enter', 'cd']);
    assert.deepEqual(
      (await page.evaluate(() => window.data[0])).split('\n').filter(Boolean),
      ['ab', 'cd']
    );
  });
}

// What the user types is stored as it is in a note that is not drawn again,
// however the plugin keeps it and writes it back.
const toMiddle = ['abcd', 'Home', 'ArrowRight', 'ArrowRight'];
const edits = {
  'Enter at the start of the first line': ['ab', 'Home', 'Enter', 'XY'],
  'Enter at the start, taken back': ['ab', 'Home', 'Enter', 'Backspace', 'XY'],
  'Enter twice at the start': ['ab', 'Home', 'Enter', 'Enter', 'XY'],
  'the empty line above': ['ab', 'Home', 'Enter', 'ArrowUp', 'XY'],
  'Enter in the middle of a line': [...toMiddle, 'Enter', 'XY'],
  'Shift+Enter in the middle of a line': [...toMiddle, 'Shift+Enter', 'XY'],
  'an empty line in between': ['ab', 'Enter', 'Enter', 'cd', 'ArrowUp', 'XY'],
  'Enter at the end, taken back': ['ab', 'Enter', 'Backspace', 'XY'],
};
for (const [kept, read, write, editable, space] of [
  ['markup', 'innerHTML', 'innerHTML', 'true', 'pre-wrap'],
  ['markup, spaces folded', 'innerHTML', 'innerHTML', 'true', 'normal'],
  ['lines', 'innerText', 'innerText', 'true', 'pre-wrap'],
  ['plain text', 'innerText', 'innerText', 'plaintext-only', 'pre-wrap'],
  [
    'plain text, no style',
    'innerText',
    'innerText',
    'plaintext-only',
    'normal',
  ],
  ['characters', 'innerText', 'textContent', 'plaintext-only', 'pre-wrap'],
]) {
  await check(`a note kept as ${kept} is typed into alike`, async page => {
    const wrong = [];
    for (const [name, keys] of Object.entries(edits)) {
      const results = [];
      for (const redraw of [false, true]) {
        await page.goto(`http://notes.test/${redraw}`);
        await page.addScriptTag({ content: script });
        await notes(page, read, write, '', false, { editable, space, redraw });
        await page.locator('[data-k=note0]').click();
        await press(page, keys);
        // An engine may or may not keep a line break at the very end.
        const result = (await page.evaluate(() => window.data[0]))
          .replace(/<br>(?=(<\/div>)?$)/, '')
          .replace(/\n+$/, '');
        // `innerText` doubles an empty line of an engine's own markup, so a
        // note that is read and written with it gains lines by itself.
        results.push(
          kept === 'lines'
            ? result.replace(/\n+/g, '\n').replace(/^\n/, '')
            : result
        );
      }
      if (results[0] !== results[1]) {
        wrong.push([name, ...results]);
      }
    }
    assert.deepEqual(wrong, []);
  });
}

/**
 * A list of synced items with a field each. `window.items` is the data and
 * `window.change(change)` changes it as another device would.
 */
const synced = (page, kind, keyed = true, count = 4) =>
  page.evaluate(
    ([kind, keyed, count]) => {
      ui.openPanel('Synced', el => {
        const item = id => ({ id, text: '' });
        let items = ['a', 'b', 'c', 'd'].slice(0, count).map(item);
        for (let i = 4; i < count; i++) items.push(item('i' + i));
        const list = ui.controls.virtualList({
          count: items.length,
          estimateSize: 40,
          render: index => {
            const data = items[index];
            const edit = kind === 'contenteditable';
            const field = document.createElement(
              edit ? 'div' : kind === 'textarea' ? 'textarea' : 'input'
            );
            if (edit) {
              field.contentEditable = 'true';
              field.textContent = data.text;
            } else {
              if (kind !== 'textarea') field.type = kind;
              field.value = data.text;
            }
            field.oninput = () =>
              (data.text = edit ? field.textContent : field.value);
            field.dataset.k = data.id;
            // Named by the host with an ID that is new each time.
            const wrapped = ui.controls.formField('Text', field);
            const row = document.createElement('div');
            row.append(wrapped);
            return row;
          },
          ...(keyed && { key: index => items[index].id }),
        });
        el.append(list);
        window.items = () =>
          Object.fromEntries(items.map(({ id, text }) => [id, text]));
        window.change = change => {
          if (change === 'insert') items.unshift(item('new'));
          if (change === 'remove') items.shift();
          if (change === 'rotate') items.push(items.shift());
          if (change === 'many') {
            items.unshift(
              ...Array.from({ length: 50 }, (_, i) => item('many' + i))
            );
          }
          if (change === 'drop-b') items = items.filter(i => i.id !== 'b');
          if (change === 'replace-b') {
            items = items.map(i => (i.id === 'b' ? item('z') : i));
          }
          list.update(items.length);
        };
        return { dispose() {} };
      });
    },
    [kind, keyed, count]
  );
const change = async (page, to) => {
  await page.evaluate(to => window.change(to), to);
  await page.waitForTimeout(50);
};

for (const kind of ['text', 'textarea', 'contenteditable', 'number']) {
  for (const [name, to] of [
    ['an item is added above', 'insert'],
    ['an item is removed above', 'remove'],
    ['the items move round', 'rotate'],
  ]) {
    await check(`typing goes on in a ${kind} when ${name}`, async page => {
      await synced(page, kind);
      await page.locator('[data-k=b]').click();
      await page.keyboard.type('12');
      await change(page, to);
      assert.equal(await focusedKey(page), 'b');
      await page.keyboard.type('34');
      assert.equal((await page.evaluate(() => window.items())).b, '1234');
    });
  }
}

await check('typing follows an item that many are added above', async page => {
  await synced(page, 'text');
  await page.locator('[data-k=b]').click();
  await page.keyboard.type('12');
  await change(page, 'many');
  await page.keyboard.type('34');
  assert.equal((await page.evaluate(() => window.items())).b, '1234');
});

for (const [name, to, typed] of [
  ['is removed', 'drop-b', '12'],
  ['is replaced', 'replace-b', '12'],
  ['is removed before a key', 'drop-b', ''],
]) {
  await check(`no key reaches another item when one ${name}`, async page => {
    await synced(page, 'text');
    await page.locator('[data-k=b]').click();
    await page.keyboard.type(typed);
    await change(page, to);
    await page.keyboard.type('34');
    const items = await page.evaluate(() => window.items());
    assert.deepEqual(Object.values(items).filter(Boolean), []);
    assert.equal(
      await page.evaluate(() => document.activeElement.className),
      'ext-virtual-row'
    );
  });
}

await check('IDs that are new each time do not move the focus', async page => {
  await page.evaluate(() => {
    ui.openPanel('Named by the host', el => {
      const data = ['', ''];
      window.data = data;
      const list = ui.controls.virtualList({
        count: 3,
        estimateSize: 40,
        render: index => {
          const field = document.createElement('input');
          // The last row adds items, and only it has an ID that stays.
          if (index === 2) {
            field.id = 'add-item';
            return field;
          }
          field.value = data[index];
          field.dataset.k = 'item' + index;
          field.oninput = () => {
            data[index] = field.value;
            list.update();
          };
          return ui.controls.formField('Text', field);
        },
      });
      el.append(list);
      return { dispose() {} };
    });
  });
  await page.locator('[data-k=item1]').click();
  await page.keyboard.type('typed');
  assert.equal(await focusedKey(page), 'item1');
  assert.deepEqual(await page.evaluate(() => window.data), ['', 'typed']);
});

await check(
  'without keys, the focus stays in the row at its place',
  async page => {
    await synced(page, 'text', false);
    await page.locator('[data-k=b]').click();
    await page.keyboard.type('12');
    await change(page, 'insert');
    const place = () =>
      page.evaluate(() =>
        document.activeElement
          .closest('[role=listitem]')
          .getAttribute('aria-posinset')
      );
    // The row that the user types in is not replaced.
    assert.deepEqual([await focusedKey(page), await place()], ['b', '2']);
    // It is drawn once the user has left it.
    await page.locator('[data-k=d]').click();
    await page.waitForTimeout(600);
    assert.deepEqual([await focusedKey(page), await place()], ['d', '5']);
    assert.deepEqual(
      await page.evaluate(() =>
        [...document.querySelectorAll('.ext-virtual input')].map(
          input => input.dataset.k
        )
      ),
      ['new', 'a', 'b', 'c', 'd']
    );
  }
);

/** Two items that a timer draws again all the time. */
const restless = page =>
  page.evaluate(() => {
    ui.openPanel('Restless', el => {
      window.clicks = [];
      const list = ui.controls.virtualList({
        count: 2,
        estimateSize: 60,
        render: index => {
          const row = document.createElement('div');
          const button = document.createElement('button');
          button.textContent = 'Press';
          button.style.minHeight = '44px';
          button.onclick = () => window.clicks.push(index);
          const choice = document.createElement('select');
          choice.add(new Option('One'));
          choice.add(new Option('Two'));
          row.append(button, choice);
          return row;
        },
      });
      el.append(list);
      const timer = setInterval(() => list.update(), 2);
      return { dispose: () => clearInterval(timer) };
    });
  });

for (const hasTouch of isWebKit ? [false] : [false, true]) {
  await check(
    `a press by ${hasTouch ? 'finger' : 'mouse'} is not lost to a timer`,
    async page => {
      await restless(page);
      for (const place of [1, 0, 1]) {
        const { x, y } = await page.evaluate(place => {
          const buttons = document.querySelectorAll('.ext-virtual button');
          return buttons[place].getBoundingClientRect().toJSON();
        }, place);
        if (hasTouch) {
          await page.touchscreen.tap(x + 9, y + 9);
        } else {
          await page.mouse.move(x + 9, y + 9);
          await page.mouse.down();
          await page.waitForTimeout(60);
          await page.mouse.up();
        }
        await page.waitForTimeout(30);
      }
      assert.deepEqual(await page.evaluate(() => window.clicks), [1, 0, 1]);
    },
    { hasTouch }
  );
}

await check('an open list of choices stays until one is chosen', async page => {
  await restless(page);
  // As the engine reports it. A real press opens a window of its own.
  await page.evaluate(() => {
    const select = document.querySelectorAll('.ext-virtual select')[1];
    window.first = select;
    select.focus();
    for (const type of ['pointerdown', 'pointerup']) {
      select.dispatchEvent(new PointerEvent(type, { bubbles: true }));
    }
  });
  const isFirst = () =>
    page.evaluate(() => document.activeElement === window.first);
  await page.waitForTimeout(50);
  assert(await isFirst(), 'replaced while it is open');
  await page.evaluate(() => {
    window.first.value = 'Two';
    window.first.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(50);
  assert(await isFirst(), 'replaced while the user is in it');
  await leaveList(page);
  assert(!(await page.evaluate(() => window.first.isConnected)));
});

/** Items whose control turns into a field when it is pressed. */
const pressToEdit = (page, control, hasRefresh = true) =>
  page.evaluate(
    ({ control, hasRefresh }) => {
      window.items = ['a', 'b', 'c'].map(id => ({ id, text: id }));
      window.editing = undefined;
      const make = ({ id, text }) => {
        if (editing === id) {
          const field = document.createElement('input');
          field.value = text;
          field.oninput = () =>
            (items.find(item => item.id === id).text = field.value);
          return field;
        }
        const edit = () => {
          window.editing = id;
          list.update();
          // Without `refresh` the row is not drawn yet.
          list.querySelector('input:not([type])')?.focus();
        };
        if (control === 'button' || control === 'menu') {
          const button = document.createElement('button');
          button.textContent = text;
          button[control === 'menu' ? 'oncontextmenu' : 'onclick'] = edit;
          return button;
        }
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = control === 'radio' ? 'radio' : 'checkbox';
        box.style.cssText = 'appearance: auto; width: 20px; height: 20px';
        box.onchange = edit;
        const name = document.createElement('span');
        name.textContent = text;
        label.append(box, name);
        return label;
      };
      const render = index => {
        const row = document.createElement('div');
        row.style.height = '44px';
        row.append(make(items[index]));
        return row;
      };
      const list = ui.controls.virtualList({
        count: 3,
        estimateSize: 44,
        render,
        key: index => items[index].id,
        ...(hasRefresh && {
          refresh: (row, index) => row.replaceChildren(make(items[index])),
        }),
      });
      window.list = list;
      // Not in a panel, which Escape closes.
      document.body.append(list);
    },
    { control, hasRefresh }
  );
const second = '.ext-virtual-row:nth-child(2)';
for (const [control, target, ways] of [
  ['button', 'button', ['mouse', 'finger', 'Enter', 'Space']],
  ['checkbox', 'input', ['mouse', 'finger', 'Space']],
  ['radio', 'input', ['mouse', 'finger', 'Space']],
  // The label passes its click on to the box.
  ['label', 'span', ['mouse', 'finger']],
  ['menu', 'button', ['right button']],
]) {
  for (const way of ways) {
    if (isWebKit && way === 'finger') {
      continue;
    }
    await check(
      `with refresh, a press opens a field at once: ${control} ${way}`,
      async page => {
        await pressToEdit(page, control);
        const pressed = page.locator(`${second} ${target}`);
        if (way === 'finger') {
          await pressed.tap();
        } else if (way === 'mouse' || way === 'right button') {
          await pressed.click({ button: way === 'mouse' ? 'left' : 'right' });
        } else {
          await pressed.focus();
          await page.keyboard.press(way);
        }
        await page.waitForTimeout(30);
        await page.keyboard.press('End');
        await page.keyboard.type('X');
        assert.deepEqual(
          await page.evaluate(() => items.map(item => item.text)),
          ['a', 'bX', 'c']
        );
      },
      { hasTouch: way === 'finger' }
    );
  }
}

await check(
  'without refresh, a row in use changes once it is left',
  async page => {
    await pressToEdit(page, 'button', false);
    await page.evaluate(() => {
      window.advice = [];
      lifetime.advise = message => advice.push(message);
    });
    const fields = page.locator('.ext-virtual input');
    await page.locator(`${second} button`).focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(600);
    assert.equal(await fields.count(), 0);
    assert((await page.evaluate(() => advice[0])).includes('`refresh`'));
    // The keyboard still acts on the row, and no key is lost.
    await page.keyboard.press('Tab');
    await page.waitForTimeout(600);
    assert.equal(await page.locator(`${second} input`).count(), 1);
    // The field in turn does not close while the user is in it.
    await fields.click();
    await page.keyboard.press('End');
    await page.keyboard.type('X');
    await page.evaluate(() => {
      window.editing = undefined;
      list.update();
    });
    await page.keyboard.type('Y');
    assert.equal(await fields.inputValue(), 'bXY');
    await leaveList(page);
    assert.equal(await fields.count(), 0);
    assert.deepEqual(await page.evaluate(() => items.map(item => item.text)), [
      'a',
      'bXY',
      'c',
    ]);
  }
);

for (const way of ['mouse', 'Enter', 'Space']) {
  await check(
    `a panel opened after update() gives the focus back to the row: ${way}`,
    async page => {
      await page.evaluate(() => {
        const list = ui.controls.virtualList({
          count: 3,
          estimateSize: 44,
          render: index => {
            const button = document.createElement('button');
            button.textContent = 'Open ' + index;
            button.onclick = () => {
              list.update();
              ui.openPanel('Details', () => ({ dispose() {} }));
            };
            return button;
          },
        });
        document.body.append(list);
      });
      const button = page.locator(`${second} button`);
      if (way === 'mouse') {
        await button.click();
      } else {
        await button.focus();
        await page.keyboard.press(way);
      }
      await page.waitForTimeout(50);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(50);
      assert.equal(
        await page.evaluate(() =>
          document.activeElement
            .closest('.ext-virtual-row')
            ?.getAttribute('aria-posinset')
        ),
        '2'
      );
    }
  );
}

await check(
  'a click that draws the rows does not lose the change of a box',
  async page => {
    await page.evaluate(() => {
      window.done = [false, false, false];
      const list = ui.controls.virtualList({
        count: 3,
        estimateSize: 44,
        render: index => {
          const label = document.createElement('label');
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.style.cssText = 'appearance: auto; width: 20px; height: 20px';
          box.checked = done[index];
          box.onchange = () => (done[index] = box.checked);
          const name = document.createElement('span');
          name.textContent = 'Item ' + index;
          label.append(box, name);
          // As a list does that marks the row that was clicked last.
          label.onclick = () => list.update();
          return label;
        },
      });
      document.body.append(list);
    });
    await page.locator(`${second} span`).click();
    await page.waitForTimeout(30);
    await page.locator('.ext-virtual-row:nth-child(3) input').click();
    await page.waitForTimeout(30);
    assert.deepEqual(await page.evaluate(() => done), [false, true, true]);
    assert.deepEqual(
      await page.evaluate(() =>
        [...document.querySelectorAll('.ext-virtual input')].map(
          box => box.checked
        )
      ),
      [false, true, true]
    );
  }
);

/** A list whose rows are drawn again by every click in them. */
const marked = (page, body, options = '') =>
  page.evaluate(
    ([body, options]) => {
      window.log = [];
      window.last = undefined;
      window.make = (name, set = {}, ...content) => {
        const element = Object.assign(document.createElement(name), set);
        element.append(...content);
        return element;
      };
      window.box = (type, set) => {
        const box = make('input', { type, ...set });
        box.style.cssText = 'appearance: auto; width: 20px; height: 20px';
        return box;
      };
      const content = new Function('index', body);
      window.list = ui.controls.virtualList({
        count: 3,
        estimateSize: 60,
        render: index => {
          const row = make('div', {}, ...content(index));
          row.style.height = '60px';
          row.dataset.index = index;
          row.onclick = () => {
            window.last = index;
            if (!window.quiet) list.update();
          };
          return row;
        },
        ...new Function(`return {${options}}`)(),
      });
      document.body.append(list);
    },
    [body, options]
  );
const act = async (page, control, way) => {
  if (way === 'mouse') {
    await control.click();
  } else if (way === 'finger') {
    await control.tap();
  } else {
    await control.focus();
    await page.keyboard.press(way);
  }
  await page.waitForTimeout(40);
};
const log = page => page.evaluate(() => window.log);
const marks = page =>
  page.evaluate(() =>
    [...document.querySelectorAll('.ext-virtual input')].map(box => box.checked)
  );

for (const way of ['mouse', 'finger', 'Space', 'Enter']) {
  for (const mode of ['index', 'key', 'refresh']) {
    if (isWebKit && way === 'finger') {
      continue;
    }
    await check(
      `a click that draws the rows does not lose the submit of a form: ${way} ${mode}`,
      async page => {
        await marked(
          page,
          `window.saved ??= ['a', 'b', 'c'];
          window.typed ??= [...saved];
          const field = make('input', { name: 'text', value: typed[index] });
          // The keyboard leaves the field before it presses the button, and the
          // row is drawn anew then. A pointer is still down on the row.
          // So does a refresh, which writes what is stored.
          if (${mode === 'refresh' || !['mouse', 'finger'].includes(way)}) {
            field.oninput = () => (typed[index] = field.value);
          }
          const form = make('form', {
            onsubmit: event => {
              event.preventDefault();
              saved[index] = typed[index] = new FormData(form).get('text');
            },
          }, field, make('button', { textContent: 'Save' }));
          return [form];`,
          {
            index: '',
            key: "key: index => 'k' + index",
            refresh:
              "refresh: (row, index) => (row.querySelector('input').value = typed[index])",
          }[mode]
        );
        await page.locator(`${second} input`).click();
        await page.keyboard.press('End');
        await page.keyboard.type('X');
        await act(page, page.locator(`${second} button`), way);
        assert.deepEqual(
          await page.evaluate(() => [
            saved,
            [...list.querySelectorAll('input')].map(field => field.value),
          ]),
          [
            ['a', 'bX', 'c'],
            ['a', 'bX', 'c'],
          ]
        );
      },
      { hasTouch: way === 'finger' }
    );
  }
}

for (const way of ['mouse', 'Space', 'Enter']) {
  await check(
    `a click that draws the rows does not lose what the browser does next: ${way}`,
    async page => {
      await marked(
        page,
        `const menu = make('div', { id: 'menu' + index, popover: 'auto' }, 'Menu');
        menu.addEventListener('beforetoggle', event =>
          log.push(event.newState + index));
        const open = make('button', { className: 'open' }, 'Open');
        open.setAttribute('popovertarget', menu.id);
        const more = make('details', { open: window.more === index },
          make('summary', {}, 'More'));
        more.ontoggle = () => more.open && (window.more = index);
        return [make('a', { href: '#at' + index }, 'Go'), open, menu, more,
          make('form', { onreset: event => log.push('reset' + index) },
            make('button', { type: 'reset' }, 'Reset'))];`
      );
      await act(page, page.locator(`${second} .open`), way);
      assert.equal((await log(page))[0], 'open1');
      await page.keyboard.press('Escape');
      await page.evaluate(() => (window.log = []));
      await act(page, page.locator(`${second} [type=reset]`), way);
      assert.deepEqual(await log(page), ['reset1']);
      await act(page, page.locator(`${second} summary`), way);
      assert.equal(await page.evaluate(() => window.more), 1);
      if (way !== 'Space') {
        await act(page, page.locator(`${second} a`), way);
        assert.equal(await page.evaluate(() => location.hash), '#at1');
      }
    }
  );
}

for (const mode of ['index', 'key', 'refresh']) {
  await check(
    `a double click reaches the list when each click draws the rows: ${mode}`,
    async page => {
      await marked(
        page,
        `return [make('span', {}, 'Item ' + index), ...(window.editing === index ? [make('input')] : [])];`,
        {
          index: '',
          key: "key: index => 'k' + index",
          refresh: `refresh: (row, index) => {
            row.querySelector('input')?.remove();
            if (window.editing === index) row.append(make('input'));
          }`,
        }[mode]
      );
      await page.evaluate(() => {
        for (const target of [list, window]) {
          target.addEventListener('dblclick', event => {
            const row = event.target.closest('[data-index]');
            const { top } = event.target.getBoundingClientRect();
            log.push([row.dataset.index, top >= 60 && top < 120]);
          });
        }
        list.addEventListener('dblclick', event => {
          window.editing = +event.target.closest('[data-index]').dataset.index;
          list.update();
          list.querySelector('input')?.focus();
        });
      });
      await page.locator(`${second} span`).dblclick();
      assert.deepEqual(await log(page), [
        ['1', true],
        ['1', true],
      ]);
      if (mode !== 'refresh') return;
      await page.keyboard.type('X');
      assert.equal(await page.locator(`${second} input`).inputValue(), 'X');
      assert.equal(await page.locator('.ext-virtual-row').count(), 3);
    }
  );
}

for (const whose of ['list', 'row']) {
  for (const mode of ['index', 'key']) {
    await check(
      `a double click can make the text of a row editable: ${whose} ${mode}`,
      async page => {
        await marked(
          page,
          `window.texts ??= ['a', 'b', 'c'];
          log.push('render');
          const text = make('span', { oninput: () =>
            (texts[index] = text.textContent) }, texts[index]);
          text.style.cssText = 'display: inline-block; min-width: 80px';
          const edit = ({ target }) => {
            target.contentEditable = 'plaintext-only';
            target.focus();
            getSelection().selectAllChildren(target);
          };
          if ('${whose}' === 'row') text.ondblclick = edit;
          else window.set ??= setTimeout(() => (list.ondblclick = edit));
          return [text];`,
          "release: () => log.push('release')," +
            (mode === 'key' ? "key: index => 'k' + index" : '')
        );
        await page.waitForTimeout(30);
        await page.locator(`${second} span`).dblclick();
        await page.waitForTimeout(40);
        await page.keyboard.type('XY');
        assert.deepEqual(await page.evaluate(() => texts), ['a', 'XY', 'c']);
        assert.deepEqual(
          await page.evaluate(() =>
            [...list.querySelectorAll('[role=listitem]')].map(row => [
              row.textContent,
              row.ariaPosInSet,
            ])
          ),
          [
            ['a', '1'],
            ['XY', '2'],
            ['c', '3'],
          ]
        );
        // Each row is released once, and those that show are not.
        const count = async what =>
          (await log(page)).filter(entry => entry === what).length;
        assert.equal((await count('render')) - (await count('release')), 3);
        await page.evaluate(() => list.dispose());
        assert.equal(await count('render'), await count('release'));
      }
    );
  }
}

for (const type of ['checkbox', 'radio']) {
  for (const passed of ['box', 'label']) {
    for (const mode of ['index', 'refresh']) {
      await check(
        `a click on the row can be passed on: ${type} ${passed} ${mode}`,
        async page => {
          await marked(
            page,
            `window.done ??= [false, false, false];
            const mark = box('${type}', { checked: done[index] });
            // A refresh writes what is stored, so it must come after the change.
            window.quiet = ${mode === 'refresh'};
            mark.onchange = () => {
              done[index] = mark.checked;
              list.update();
            };
            const label = make('label', {}, mark);
            return [label, make('span', { onclick: () =>
              ${passed === 'box' ? 'mark' : 'label'}.click() }, 'Item ' + index)];`,
            mode === 'refresh'
              ? "refresh: (row, index) => (row.querySelector('input').checked = done[index])"
              : ''
          );
          await act(page, page.locator(`${second} span`), 'mouse');
          assert.deepEqual(await page.evaluate(() => done), [
            false,
            true,
            false,
          ]);
          assert.deepEqual(await marks(page), [false, true, false]);
        }
      );
    }
  }
}

for (const way of ['ArrowRight', 'mouse']) {
  await check(
    `a click that draws the rows does not lose the choice in a row: ${way}`,
    async page => {
      await marked(
        page,
        `window.values ??= ['a', 'a', 'a'];
        return ['a', 'b', 'c'].map(value => box('radio', {
          name: 'g' + index, value, checked: values[index] === value,
          onchange: () => (values[index] = value),
        }));`
      );
      const at = way === 'mouse' ? 'b' : 'a';
      await act(page, page.locator(`${second} [value=${at}]`), way);
      assert.deepEqual(await page.evaluate(() => values), ['a', 'b', 'a']);
      assert.equal(
        (await marks(page)).map(Number).join(''),
        '100' + '010' + '100'
      );
    }
  );
  await check(
    `a click that draws the rows does not lose the choice of a row: ${way}`,
    async page => {
      await marked(
        page,
        `window.chosen ??= 0;
        return [box('radio', { name: 'one', value: index,
          checked: chosen === index,
          onchange: () =>
            (window.chosen = +list.querySelector(':checked').value) })];`
      );
      const at = way === 'mouse' ? second : '.ext-virtual-row:nth-child(1)';
      await act(page, page.locator(`${at} input`), way);
      assert.equal(await page.evaluate(() => chosen), 1);
      assert.deepEqual(await marks(page), [false, true, false]);
    }
  );
}

for (const control of ['button', 'submit', 'checkbox']) {
  await check(
    `a click that a script sends as the focus moves does not lose the focus: ${control}`,
    async page => {
      await marked(
        page,
        `window.items ??= ['a', 'b', 'c'];
        window.other ??= ['', '', ''];
        const save = () => {
          items[index] = field.value;
          list.update();
        };
        const field = make('input', { className: 'field', value: items[index] });
        const next = make('input', { className: 'next', value: other[index],
          oninput: () => (other[index] = next.value) });
        const passed = {
          button: () => make('button', { type: 'button', onclick: save }, 'Save'),
          submit: () => make('button', {}, 'Save'),
          checkbox: () => box('checkbox', { onchange: save }),
        }['${control}']();
        field.onblur = () => field.value !== items[index] && passed.click();
        return [make('form', { onsubmit: event => {
          event.preventDefault();
          save();
        } }, field, next, passed)];`
      );
      await page.locator(`${second} .field`).click();
      await page.keyboard.press('End');
      await page.keyboard.type('X');
      await page.keyboard.press('Tab');
      await page.keyboard.type('hello');
      assert.deepEqual(await page.evaluate(() => [items, other]), [
        ['a', 'bX', 'c'],
        ['', 'hello', ''],
      ]);
    }
  );
}

await check(
  'a field that refresh hides gives the focus to its row',
  async page => {
    await page.evaluate(() => {
      window.open = true;
      window.list = ui.controls.virtualList({
        count: 2,
        estimateSize: 40,
        render: () => {
          const row = document.createElement('div');
          row.append(document.createElement('input'));
          return row;
        },
        refresh: row => (row.firstElementChild.hidden = !open),
      });
      document.body.append(list);
      list.querySelector('input').focus();
      open = false;
      list.update();
    });
    await page.waitForTimeout(50);
    assert.equal(
      await page.evaluate(() => document.activeElement.ariaPosInSet),
      '1'
    );
  }
);

/** Rows whose field is a web component, which has no box of its own. */
const componentRows = (page, how) =>
  page.evaluate(how => {
    const make = (mode, content) => {
      const host = document.createElement('div');
      const root = host.attachShadow({ mode });
      root.innerHTML = '<style>:host { display: contents }</style>';
      root.append(content);
      return host;
    };
    window.data = ['', '', ''];
    window.fields = [];
    window.hide = () => {};
    window.list = ui.controls.virtualList({
      count: 3,
      estimateSize: 40,
      key: index => index,
      render: index => {
        const field = document.createElement('input');
        field.oninput = () => {
          data[index] = field.value;
          list.update();
        };
        fields[index] = field;
        const row = document.createElement('div');
        let content = field;
        if (how === 'slotted') {
          content = make('open', document.createElement('slot'));
          content.append(field);
        } else {
          content = make(how === 'closed' ? 'closed' : 'open', field);
          if (how === 'nested') {
            content = make('open', content);
          }
        }
        row.append(content);
        return row;
      },
      refresh: (row, index) => {
        if (fields[index].value !== data[index]) {
          fields[index].value = data[index];
        }
        if (index === 1) {
          hide(row.firstElementChild, fields[index]);
        }
      },
    });
    document.body.append(list);
  }, how);

for (const how of ['open', 'closed', 'nested', 'slotted']) {
  await check(
    `typing goes on in a component without a box: ${how}`,
    async page => {
      await componentRows(page, how);
      await page.evaluate(() => fields[1].focus());
      await page.keyboard.type('hel');
      // As by a timer or a sync.
      await page.evaluate(() => list.update());
      await page.keyboard.type('lo');
      assert.deepEqual(await page.evaluate(() => data), ['', 'hello', '']);
    }
  );
  for (const [what, hide] of Object.entries({
    'the component': host => (host.style.display = 'none'),
    'its row': host => (host.parentElement.style.display = 'none'),
    // What a closed component does inside cannot be seen.
    ...(how !== 'closed' && {
      'the field in it': (_, field) => (field.style.display = 'none'),
      'the field in it by visibility': (_, field) =>
        (field.style.visibility = 'hidden'),
    }),
  })) {
    await check(
      `hiding ${what} gives the focus to the row: ${how}`,
      async page => {
        await componentRows(page, how);
        await page.evaluate(hide => {
          fields[1].focus();
          window.hide = (0, eval)(hide);
          list.update();
        }, String(hide));
        await page.waitForTimeout(50);
        assert.equal(
          await page.evaluate(() => document.activeElement.ariaPosInSet),
          '2'
        );
      }
    );
  }
}

for (const key of ['Enter', 'Escape']) {
  await check(
    `with refresh, ${key} closes the field of a row, which gets the focus`,
    async page => {
      await pressToEdit(page, 'button');
      await page.evaluate(key => {
        list.addEventListener('keydown', event => {
          if (event.key !== key || !editing) return;
          window.editing = undefined;
          list.update();
          window.open = list.querySelectorAll('input').length;
        });
      }, key);
      await page.locator(`${second} button`).click();
      await page.keyboard.press('End');
      await page.keyboard.type('X');
      await page.keyboard.press(key);
      assert.equal(await page.evaluate(() => window.open), 0);
      assert.deepEqual(
        await page.evaluate(() => [
          document.activeElement.className,
          document.activeElement.textContent,
        ]),
        ['ext-virtual-row', 'bX']
      );
      // The next stop of Tab is the button in its stead.
      await page.keyboard.press('Tab');
      assert.equal(
        await page.evaluate(() => document.activeElement.textContent),
        'bX'
      );
    }
  );
}

const { outputFiles: libraries } = await build({
  stdin: {
    contents: `
      import { html, LitElement, render } from 'lit';
      import { repeat } from 'lit/directives/repeat.js';
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      Object.assign(window, { html, LitElement, render, repeat, createElement, createRoot });
    `,
    resolveDir: import.meta.dirname,
  },
  bundle: true,
  format: 'iife',
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
});
/** Rows that are plain, or that a library draws after `refresh` has returned. */
async function libraryRows(page, library) {
  await page.addScriptTag({ content: libraries[0].text });
  await page.evaluate(library => {
    window.data = ['t0', 't1', 't2'];
    window.editing = undefined;
    window.edit = index => {
      editing = index;
      list.update();
    };
    const input = index => event => (data[index] = event.target.value);
    customElements.define(
      'x-row',
      class extends LitElement {
        static properties = { index: {}, text: {}, open: {} };
        render() {
          const { index, text, open } = this;
          return open
            ? html`<input .value=${text} @input=${input(index)} />
                <button>Cancel</button>`
            : html`<button @click=${() => edit(index)}>${text}</button>`;
        }
      }
    );
    const roots = new WeakMap();
    const show = (element, index) => {
      const open = editing === index;
      const text = data[index];
      if (library === 'Lit') {
        Object.assign(element, { index, text, open });
      } else if (library === 'DOM') {
        if (open && element.querySelector('input')) return;
        const control = document.createElement(open ? 'input' : 'button');
        if (open) {
          control.value = text;
          control.oninput = input(index);
        } else {
          control.textContent = text;
          control.onclick = () => edit(index);
        }
        element.replaceChildren(control);
        if (open) {
          const cancel = document.createElement('button');
          cancel.textContent = 'Cancel';
          element.append(cancel);
        }
      } else {
        roots.get(element).render(
          open
            ? [
                createElement('input', {
                  key: 'input',
                  defaultValue: text,
                  onInput: input(index),
                }),
                createElement('button', { key: 'cancel' }, 'Cancel'),
              ]
            : createElement('button', { onClick: () => edit(index) }, text)
        );
      }
    };
    window.list = ui.controls.virtualList({
      count: 3,
      estimateSize: 40,
      key: index => index,
      render(index) {
        const lit = library === 'Lit';
        const element = document.createElement(lit ? 'x-row' : 'div');
        if (library === 'React') roots.set(element, createRoot(element));
        show(element, index);
        return element;
      },
      refresh: show,
    });
    const outside = document.createElement('button');
    outside.textContent = 'outside';
    document.body.append(list, outside);
    /** What has the focus, through web components, and in which row. */
    window.active = () => {
      let element = document.activeElement;
      const row = element.closest('[role=listitem]')?.ariaPosInSet;
      while (element.shadowRoot?.activeElement) {
        element = element.shadowRoot.activeElement;
      }
      return [element.className || element.localName, row];
    };
  }, library);
  await page.locator('[role=listitem] button').nth(1).click();
  await page.locator('[role=listitem] input').focus();
  await page.keyboard.press('End');
  await page.keyboard.type('hello');
}
const active = page => page.evaluate(() => active());

for (const library of ['Lit', 'React']) {
  for (const [how, close] of Object.entries({
    'at once': () => edit(),
    // As once the text is saved.
    'by a timer': () => setTimeout(edit, 20),
  })) {
    await check(
      `the row gets the focus when ${library} closes its field, ${how}`,
      async page => {
        await libraryRows(page, library);
        await page.evaluate(close => {
          window.close = (0, eval)(close);
          list.addEventListener('keydown', event => {
            if (event.key === 'Enter' && editing !== undefined) window.close();
          });
        }, String(close));
        await page.keyboard.press('Enter');
        await page.waitForTimeout(150);
        assert.deepEqual(await active(page), ['ext-virtual-row', '2']);
        await page.keyboard.press('Tab');
        assert.deepEqual(await active(page), ['button', '2']);
        assert.equal(await page.evaluate(() => data[1]), 't1hello');
      }
    );
  }
  await check(
    `no row takes the focus when ${library} closes a field that was left`,
    async page => {
      for (const to of ['the page', 'a button']) {
        await page.goto('about:blank');
        await page.goto('http://localhost/');
        await page.addScriptTag({ content: script });
        await libraryRows(page, library);
        // It saves with `change`, and closes with `blur`.
        await page.evaluate(() => {
          list.addEventListener('focusout', () => edit());
          for (const type of ['pointerdown', 'mousedown'])
            document.addEventListener(type, () => list.update());
        });
        if (to === 'the page') await page.mouse.click(600, 600);
        else await page.evaluate(() => list.nextSibling.focus());
        await page.waitForTimeout(150);
        assert.deepEqual(
          await active(page),
          [to === 'the page' ? 'body' : 'button', undefined],
          to
        );
        assert.equal(await page.evaluate(() => data[1]), 't1hello');
      }
    }
  );
}

// The tap that WebKit imitates sends no mouse events, so nobody leaves the field.
for (const way of isWebKit ? ['mouse'] : ['mouse', 'finger']) {
  const finger = way === 'finger';
  for (const library of ['DOM', 'Lit', 'React']) {
    for (const type of ['change', 'pointerdown', 'mousedown']) {
      await check(
        `no row takes the focus when ${library} closes a field by ${type} on the page, by ${way}`,
        async page => {
          await libraryRows(page, library);
          await page.evaluate(type => {
            let from = document;
            // No `change` comes out of the shadow root that Lit draws in.
            if (type === 'change') {
              from = document.activeElement;
              from = from.shadowRoot?.activeElement ?? from;
            }
            from.addEventListener(type, () => edit());
            // The field had the focus while its row was refreshed.
            list.update();
          }, type);
          if (finger) await page.touchscreen.tap(600, 600);
          else await page.mouse.click(600, 600);
          await page.waitForTimeout(150);
          assert.deepEqual(await active(page), ['body', undefined]);
          assert.equal(await page.locator('[role=listitem] input').count(), 0);
          assert.equal(await page.evaluate(() => data[1]), 't1hello');
        },
        { hasTouch: finger }
      );
    }
    // A button beside the field, or in a toolbar, that closes it. Many keep the
    // focus where it is, so that the field does not save first.
    for (const place of ['in the row', 'outside']) {
      for (const type of ['pointerdown', 'mousedown', 'click']) {
        for (const keeps of [true, false]) {
          const does = keeps ? 'keeps' : 'takes';
          await check(
            `a button ${place} that ${does} the focus has ${library} close the field by ${type}, by ${way}`,
            async page => {
              await libraryRows(page, library);
              await page.evaluate(
                ({ type, keeps }) => {
                  const on = (type, run) =>
                    document.body.addEventListener(type, event => {
                      const name = event.composedPath()[0].textContent;
                      if (/^(Cancel|outside)$/.test(name)) run(event);
                    });
                  if (keeps) on('mousedown', event => event.preventDefault());
                  on(type, () => edit());
                },
                { type, keeps }
              );
              const button = page.getByText(
                place === 'outside' ? 'outside' : 'Cancel'
              );
              const box = await button.boundingBox();
              const at = [box.x + box.width / 2, box.y + box.height / 2];
              if (finger) await page.touchscreen.tap(...at);
              else await page.mouse.click(...at);
              await page.waitForTimeout(150);
              assert.deepEqual(
                await active(page),
                place === 'outside' && !keeps
                  ? ['button', undefined]
                  : ['ext-virtual-row', '2']
              );
              assert.equal(await page.getByText('Cancel').count(), 0);
            },
            { hasTouch: finger }
          );
        }
      }
    }
    await check(
      `the row gets the focus when a button outside has ${library} close the field, by ${way}`,
      async page => {
        await libraryRows(page, library);
        await page.evaluate(() => {
          const outside = list.nextSibling;
          // As the buttons of a toolbar, it leaves the focus where it is.
          outside.addEventListener('mousedown', event =>
            event.preventDefault()
          );
          outside.addEventListener('click', () => edit());
        });
        const outside = page.getByText('outside');
        await (finger ? outside.tap() : outside.click());
        await page.waitForTimeout(150);
        assert.deepEqual(await active(page), ['ext-virtual-row', '2']);
      },
      { hasTouch: finger }
    );
  }
}

/** Checks that run side by side, as they mostly wait. */
const waiting = [];
const later = (...args) => waiting.push(() => check(...args));
async function together(jobs, limit) {
  const left = [...jobs];
  const work = async () => {
    for (let job = left.shift(); job; job = left.shift()) {
      await job();
    }
  };
  await Promise.all(Array.from({ length: limit }, work));
}

for (const [then, expected] of Object.entries({
  waits: 'a',
  'clicks the page': 'body',
  'clicks the panel around the list': 'body',
  'clicks the item': 'a',
  'clicks another item': 'b',
  'clicks a button': 'button',
  'clicks a tool that keeps the focus': 'a',
  'confirms it in a dialog': 'a',
  'confirms it in an element with the role of one': 'a',
  'confirms it in a web component': 'a',
  // Only a dialog can be known to ask about the move. A plugin whose own button
  // in the page does has to set the focus itself.
  'confirms it with a button': 'body',
})) {
  later(
    `focus after a move that is drawn late, when the user ${then}`,
    async page => {
      await page.evaluate(then => {
        let ids = ['a', 'b', 'c'];
        const list = document.createElement('ul');
        const draw = () =>
          list.replaceChildren(
            ...ids.map(id => {
              const item = document.createElement('li');
              item.dataset.sortId = id;
              item.textContent = id;
              return item;
            })
          );
        function ask() {
          const dialog = document.createElement(
            then.endsWith('in a dialog') ? 'dialog' : 'div'
          );
          let root = dialog;
          if (then.endsWith('web component')) {
            root = document.createElement('div');
            dialog.attachShadow({ mode: 'open' }).append(root);
          }
          // Some draw their buttons as other elements.
          const plain = then.endsWith('with a button');
          if (!plain && !dialog.showModal) root.setAttribute('role', 'dialog');
          const yes = document.createElement(plain ? 'button' : 'span');
          yes.textContent = 'Yes';
          yes.onclick = () => {
            dialog.remove();
            setTimeout(draw, 100);
          };
          root.append(yes);
          document.body.append(dialog);
          setTimeout(() => dialog.showModal?.());
        }
        ui.sortable(list, {
          items: 'li',
          onMove(id, { before }) {
            ids = ids.filter(other => other !== id);
            ids.splice(before ? ids.indexOf(before) : ids.length, 0, id);
            if (then.startsWith('confirms')) ask();
            else setTimeout(draw, 400);
          },
        });
        draw();
        const panel = document.createElement('div');
        panel.setAttribute('role', 'dialog');
        panel.style.padding = '20px';
        const button = document.createElement('button');
        button.textContent = 'Button';
        const tool = document.createElement('span');
        tool.textContent = 'Tool';
        tool.onmousedown = event => event.preventDefault();
        panel.append(list, button, tool);
        document.body.append(panel);
      }, then);
      await item(page, 'a').focus();
      for (const key of [' ', 'ArrowDown', ' ']) await page.keyboard.press(key);
      if (then === 'clicks the page') await page.mouse.click(600, 600);
      if (then.startsWith('clicks the panel')) await page.mouse.click(300, 15);
      if (then === 'clicks the item') await item(page, 'a').click();
      if (then === 'clicks another item') await item(page, 'b').click();
      if (then === 'clicks a button') await page.getByText('Button').click();
      if (then.startsWith('clicks a tool'))
        await page.getByText('Tool').click();
      if (then.startsWith('confirms')) await page.getByText('Yes').click();
      await page.waitForTimeout(600);
      assert.deepEqual(await page.locator('li').allTextContents(), [
        'b',
        'a',
        'c',
      ]);
      assert.equal(
        await page.evaluate(
          () =>
            document.activeElement.dataset.sortId ??
            document.activeElement.localName
        ),
        expected
      );
    }
  );
}

// The next key must never reach an item that the user has turned away from.
for (const late of [0, 300]) {
  for (const by of ['keyboard', 'mouse']) {
    for (const [then, expected] of Object.entries({
      'clicks a card of the other list': 'b',
      // The card is gone before the press can give it the focus.
      'presses a card that is drawn again at once': 'body',
      'goes to a card of the other list by key': 'b',
      'clicks a card of a list inside a card': 'y',
      'clicks a field beside the lists': 'body',
      'clicks a field in a card': 'body',
      'clicks a tool that keeps the focus': 'a',
      'clicks a button beside the lists': 'body',
    })) {
      later(
        `focus after a move by ${by} drawn after ${late} ms, when the user ${then} and all is drawn again`,
        async page => {
          await page.evaluate(late => {
            window.data = {
              todo: ['c', 'b', 'a'],
              done: ['d', 'e'],
              in: ['y'],
            };
            window.moves = [];
            window.deleted = [];
            const view = document.createElement('div');
            view.innerHTML =
              '<style>li { padding: 12px; width: 200px }</style><div></div><ul id="todo"></ul><ul id="done"></ul><ul id="in"></ul>';
            document.body.append(view);
            const lists = {};
            for (const id of ['in', 'todo', 'done'])
              lists[id] = view.querySelector('#' + id);
            window.draw = () => {
              view.children[1].innerHTML =
                '<input id="beside"><button>Button</button><span id="tool">Tool</span>';
              view.querySelector('#tool').onmousedown = event =>
                event.preventDefault();
              for (const [name, list] of Object.entries(lists)) {
                list.replaceChildren(
                  ...data[name].map(id => {
                    const card = document.createElement('li');
                    card.dataset.sortId = id;
                    card.append(id);
                    card.onkeydown = event => {
                      if (event.key === 'Delete' && event.target === card)
                        deleted.push(id);
                    };
                    if (id === 'b')
                      card.append(document.createElement('input'));
                    if (id === 'd') card.append(lists.in);
                    return card;
                  })
                );
              }
            };
            draw();
            for (const [name, list] of Object.entries(lists)) {
              ui.sortable(list, {
                items: 'li',
                group: name === 'in' ? undefined : 'board',
                onMove(id, to) {
                  moves.push(id);
                  for (const ids of Object.values(data)) {
                    if (ids.includes(id)) ids.splice(ids.indexOf(id), 1);
                  }
                  const ids = data[to.container];
                  ids.splice(
                    to.before ? ids.indexOf(to.before) : ids.length,
                    0,
                    id
                  );
                  if (late) setTimeout(draw, late);
                  else draw();
                },
              });
            }
          }, late);
          if (by === 'keyboard') {
            await item(page, 'a').focus();
            for (const key of [' ', 'ArrowRight', ' '])
              await page.keyboard.press(key);
          } else {
            const from = await middle(page, 'a');
            const to = await middle(page, 'e');
            await page.mouse.move(from.x, from.y);
            await page.mouse.down();
            await page.mouse.move(to.x, to.y - 4, { steps: 4 });
            await page.mouse.up();
            // A click right after the drop is taken for a part of the drag.
            await page.waitForTimeout(60);
          }
          assert.deepEqual(await page.evaluate(() => moves), ['a']);
          const type = then.includes('at once')
            ? 'mousedown'
            : then.includes('by key')
              ? 'keyup'
              : 'click';
          await page.evaluate(
            type => document.addEventListener(type, () => draw()),
            type
          );
          const at = { position: { x: 5, y: 5 } };
          if (type === 'keyup') {
            await item(page, 'b').focus();
            await page.keyboard.press('Shift');
          } else if (then.includes('inside')) await item(page, 'y').click(at);
          else if (then.includes('field beside'))
            await page.locator('#beside').click();
          else if (then.includes('field in'))
            await item(page, 'b').locator('input').click();
          else if (then.includes('tool')) await page.getByText('Tool').click();
          else if (then.includes('button'))
            await page.getByText('Button').click();
          else await item(page, 'b').click(at);
          await page.waitForTimeout(500);
          const focus = await page.evaluate(
            () =>
              document.activeElement.dataset.sortId ??
              document.activeElement.localName
          );
          for (const key of ['Delete', ' ', 'ArrowUp', ' '])
            await page.keyboard.press(key);
          const [deleted, moved] = await page.evaluate(() => [deleted, moves]);
          const reached = new Set([...deleted, ...moved.slice(1)]);
          assert.deepEqual(
            [focus, ...reached],
            expected === 'body' ? ['body'] : [expected, expected]
          );
        }
      );
    }
  }
}

// The plugin asks about each move, or is slow to draw it. Then a key says which
// item has the focus: Delete is to reach the one that the user is on, or none.
const asked = (page, options) =>
  page.evaluate(({ ask, late, handle }) => {
    window.data = { todo: ['c', 'b', 'a'], done: ['d', 'e'], in: ['x', 'y'] };
    window.deleted = [];
    const view = document.createElement('div');
    view.innerHTML =
      '<style>li { padding: 12px; width: 200px }</style><ul id="todo"></ul><ul id="done"></ul><ul id="in"></ul>';
    document.body.append(view);
    const lists = {};
    for (const id of ['in', 'todo', 'done'])
      lists[id] = view.querySelector('#' + id);
    window.draw = () => {
      for (const [name, list] of Object.entries(lists)) {
        list.replaceChildren(
          ...data[name].map(id => {
            const card = document.createElement('li');
            card.dataset.sortId = id;
            card.innerHTML = handle ? `<b class="grip">=</b>${id}` : id;
            card.onkeydown = event => {
              const on = handle ? card.firstChild : card;
              if (event.key === 'Delete' && event.target === on)
                deleted.push(id);
            };
            if (id === 'd') card.append(lists.in);
            return card;
          })
        );
      }
    };
    /** A question that the plugin draws itself, over the page or in it. */
    const own = kind =>
      new Promise(resolve => {
        const box = document.createElement(kind === 'modal' ? 'dialog' : 'div');
        if (kind === 'role') box.setAttribute('role', 'dialog');
        const ok = document.createElement('button');
        ok.textContent = 'plugins.ok';
        ok.onclick = () => {
          box.remove();
          resolve(true);
        };
        box.append(ok);
        document.body.append(box);
        box.showModal?.();
        ok.focus();
      });
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (const [name, list] of Object.entries(lists)) {
      ui.sortable(list, {
        items: 'li',
        group: name === 'in' ? undefined : 'board',
        handle: handle ? '.grip' : undefined,
        async onMove(id, to) {
          const change = () => {
            for (const ids of Object.values(data)) {
              if (ids.includes(id)) ids.splice(ids.indexOf(id), 1);
            }
            const ids = data[to.container];
            ids.splice(to.before ? ids.indexOf(to.before) : ids.length, 0, id);
            draw();
          };
          if (ask === 'drawn first') change();
          if (ask?.startsWith('after')) await wait(parseInt(ask.slice(6)));
          if (
            ask &&
            !(await (/own/.test(ask)
              ? own(ask.slice(4))
              : ui.confirm('Move it?')))
          )
            return;
          if (late) await wait(late);
          if (ask !== 'drawn first') change();
        },
      });
    }
    draw();
  }, options);
const onCard = page =>
  page.evaluate(() => {
    const at = document.activeElement;
    return at.closest('li')?.dataset.sortId ?? at.localName;
  });
const deletes = async page => {
  await page.keyboard.press('Delete');
  return page.evaluate(() => deleted);
};

for (const ask of [
  'at once',
  'after 0 ms',
  'after 50 ms',
  'drawn first',
  'own modal',
  'own role',
  'own button',
]) {
  for (const key of ['ArrowUp', 'ArrowRight', 'mouse']) {
    for (const answer of ['Enter', 'click', 'slowly']) {
      // A question in the page itself has the time of any other late move.
      if (ask === 'own button' && answer === 'slowly') continue;
      const [late, handle] = [answer === 'click' ? 200 : 0, key === 'mouse'];
      later(
        `focus after a move by ${key} that is confirmed by ${answer}, asked ${ask}`,
        async page => {
          await asked(page, { ask, late, handle });
          if (key === 'mouse') {
            const grip = async id => {
              const box = await item(page, id).locator('.grip').boundingBox();
              return [box.x + box.width / 2, box.y + box.height / 2];
            };
            const [from, to] = [await grip('a'), await grip('e')];
            await page.mouse.move(...from);
            await page.mouse.down();
            await page.mouse.move(to[0], to[1] - 4, { steps: 4 });
            await page.mouse.up();
            // A click right after the drop is taken for a part of the drag.
            await page.waitForTimeout(60);
          } else {
            await item(page, 'a').focus();
            for (const press of [' ', key, ' '])
              await page.keyboard.press(press);
          }
          const ok = page.getByText('plugins.ok');
          await ok.waitFor();
          if (answer === 'slowly') await page.waitForTimeout(2500);
          if (answer === 'click') await ok.click();
          else {
            await ok.focus();
            await page.keyboard.press('Enter');
          }
          await page.waitForTimeout(late + 250);
          assert.deepEqual(
            await page.evaluate(() => data),
            key === 'ArrowUp'
              ? { todo: ['c', 'a', 'b'], done: ['d', 'e'], in: ['x', 'y'] }
              : {
                  todo: ['c', 'b'],
                  done: key === 'mouse' ? ['d', 'a', 'e'] : ['d', 'e', 'a'],
                  in: ['x', 'y'],
                }
          );
          // A button of the page can be any button, so a press on it leaves the
          // moved item, and the focus goes with the button.
          assert.deepEqual(
            [await onCard(page), ...(await deletes(page))],
            ask === 'own button' ? ['body'] : ['a', 'a']
          );
        }
      );
    }
  }
}

for (const [then, expected] of Object.entries({
  'clicks another card and then the moved one': 'a',
  'tabs to another card and back': 'a',
  'tabs to another card': 'b',
  'clicks another card': 'b',
  'refuses it': 'a',
  'confirms it and clicks the page': 'body',
  'confirms it and clicks another card': 'b',
  'is in a field of another dialog that is drawn again': 'body',
})) {
  later(
    `focus after a move to another list that is drawn late, when the user ${then}`,
    async page => {
      const ask = /refuses|confirms/.test(then) ? 'at once' : undefined;
      await asked(page, { ask, late: 500 });
      await page.evaluate(() => {
        const panel = document.createElement('div');
        panel.setAttribute('role', 'dialog');
        panel.innerHTML = '<input id="other">';
        document.body.append(panel);
      });
      await item(page, 'a').focus();
      for (const key of [' ', 'ArrowRight', ' '])
        await page.keyboard.press(key);
      if (then.startsWith('refuses')) await page.keyboard.press('Escape');
      if (then.startsWith('confirms')) await page.keyboard.press('Enter');
      if (then.startsWith('tabs')) {
        await page.keyboard.press('Shift+Tab');
        assert.equal(await onCard(page), 'b');
        if (then.endsWith('back')) await page.keyboard.press('Tab');
      }
      if (then.includes('another card') && !then.startsWith('tabs'))
        await item(page, 'b').click();
      if (then.includes('the moved one')) await item(page, 'a').click();
      if (then.endsWith('the page')) await page.mouse.click(900, 600);
      if (then.startsWith('is in')) await page.locator('#other').click();
      await page.waitForTimeout(700);
      if (then.startsWith('is in')) {
        assert.equal(await onCard(page), 'input');
        await page.evaluate(() => {
          const panel = document.querySelector('#other').parentElement;
          panel.innerHTML = '<input id="other">';
          draw();
        });
        await page.waitForTimeout(250);
      }
      // Drawn once more, unless that would hide where the first one put the focus.
      if (then !== 'tabs to another card' && !then.startsWith('is in'))
        await page.evaluate(() => draw());
      await page.waitForTimeout(50);
      assert.deepEqual(
        [await onCard(page), ...(await deletes(page))],
        expected === 'body' ? ['body'] : [expected, expected]
      );
    }
  );
}

for (const late of [0, 200]) {
  for (const by of ['key', 'click']) {
    later(
      `focus after a move in a list inside a card, drawn after ${late} ms, when the user goes to that card by ${by}`,
      async page => {
        await asked(page, { late });
        await item(page, 'y').focus();
        for (const key of [' ', 'ArrowUp', ' ']) await page.keyboard.press(key);
        for (
          let left = 4;
          by === 'key' && left && (await onCard(page)) !== 'd';
          left--
        )
          await page.keyboard.press('Shift+Tab');
        if (by === 'click')
          await item(page, 'd').click({ position: { x: 5, y: 5 } });
        assert.equal(await onCard(page), 'd');
        await page.waitForTimeout(late);
        await page.evaluate(() =>
          document.addEventListener('keyup', () => draw(), { once: true })
        );
        await page.keyboard.press('Shift');
        await page.waitForTimeout(50);
        assert.deepEqual(
          [await onCard(page), ...(await deletes(page))],
          ['d', 'd']
        );
      }
    );
  }
}

// The focus belongs to an item, also when nothing was moved.
later(
  'an item that is drawn again keeps the focus and the scroll',
  async page => {
    await asked(page, {});
    await page.evaluate(() => (document.body.style.height = '3000px'));
    await item(page, 'b').focus();
    await page.evaluate(() => {
      scrollTo(0, 1500);
      draw();
    });
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => scrollY), 1500);
    assert.deepEqual(
      [await onCard(page), ...(await deletes(page))],
      ['b', 'b']
    );
  }
);
later('an item that is gone after a redraw is forgotten', async page => {
  await asked(page, {});
  await item(page, 'b').focus();
  await page.evaluate(() => {
    data.todo = ['c', 'a'];
    draw();
  });
  await page.waitForTimeout(50);
  assert.equal(await onCard(page), 'body');
  await page.evaluate(() => {
    data.todo = ['c', 'b', 'a'];
    draw();
  });
  await page.waitForTimeout(50);
  assert.deepEqual([await onCard(page), ...(await deletes(page))], ['body']);
});
later(
  'Tab inside the question about a move does not end the wait',
  async page => {
    await asked(page, { ask: 'own role', late: 100 });
    await item(page, 'a').focus();
    for (const key of [' ', 'ArrowRight', ' ']) await page.keyboard.press(key);
    const ok = page.getByText('plugins.ok');
    await ok.evaluate(ok => {
      const no = document.createElement('input');
      ok.before(no);
      no.focus();
    });
    await page.keyboard.press('Tab');
    await ok.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    assert.deepEqual(
      [await onCard(page), ...(await deletes(page))],
      ['a', 'a']
    );
  }
);
later('the focus follows an item in a shadow root', async page => {
  await page.evaluate(() => {
    let ids = ['a', 'b', 'c'];
    const host = document.createElement('div');
    const list = document.createElement('ul');
    host.attachShadow({ mode: 'open' }).append(list);
    document.body.append(host);
    window.focusedId = () => host.shadowRoot.activeElement?.dataset.sortId;
    window.draw = () =>
      list.replaceChildren(
        ...ids.map(id => {
          const item = document.createElement('li');
          item.dataset.sortId = item.textContent = id;
          return item;
        })
      );
    ui.sortable(list, {
      items: 'li',
      onMove(id, { before }) {
        ids = ids.filter(other => other !== id);
        ids.splice(before ? ids.indexOf(before) : ids.length, 0, id);
        setTimeout(draw, 100);
      },
    });
    draw();
  });
  const focusedId = () => page.evaluate(() => focusedId());
  await item(page, 'a').focus();
  for (const key of [' ', 'ArrowDown', ' ']) await page.keyboard.press(key);
  await page.waitForTimeout(200);
  assert.equal(await focusedId(), 'a');
  await page.keyboard.press('Tab');
  assert.equal(await focusedId(), 'c');
  await page.evaluate(() => draw());
  await page.waitForTimeout(50);
  assert.equal(await focusedId(), 'c');
});

await together(waiting, isWebKit ? 4 : 16);

// Every way to move an item, with everything the user may do before and between
// the redraws. The focus belongs to the item that was moved last or that the user
// went to since, whatever element it has. Losing it to the page is a nuisance.
// Another item getting the next key loses data, so that is checked separately,
// right after each change of the page.
const table = {
  by: ['keyboard', 'mouse', 'touch'],
  // The item, the list it goes to, and the list that is around its new place.
  where: {
    'the same list': ['a', 'todo'],
    'another list': ['a', 'done'],
    'a list in a card': ['x', 'in'],
    'another list, in a card': ['a', 'in'],
  },
  drawn: [
    'at once',
    'late',
    'twice',
    'in two steps',
    'after a confirmation',
    'late after a confirmation',
  ],
  does: [
    'waits',
    'clicks an item of the same list',
    'clicks an item of another list',
    'clicks the card around a list',
    'clicks a field',
    'clicks a button that redraws',
    'presses an item that is redrawn at once',
    'presses Tab',
    'presses Shift+Tab',
  ],
  with: [
    'replaceChildren',
    'Lit repeat',
    'Lit without keys',
    'React',
    'React without keys',
  ],
};
const cells = [];
for (const by of table.by)
  for (const [to, [id, list]] of Object.entries(table.where))
    for (const drawn of table.drawn)
      for (const does of table.does)
        for (const library of table.with) {
          const name = `table: by ${by} to ${to}, drawn ${drawn} with ${library}, the user ${does}`;
          const [same, other] =
            id === 'x' ? ['y', 'b'] : ['b', list === 'done' ? 'e' : 'y'];
          const target = does.includes('same list')
            ? same
            : does.includes('another list')
              ? other
              : does.includes('the card around')
                ? 'd'
                : does.includes('at once')
                  ? same
                  : undefined;
          if (name.includes(only))
            cells.push({ name, by, id, list, drawn, does, library, target });
        }
/** What the next key is to act on. `went` is the item that Tab has reached. */
function expectedOf({ does, id, target }, went) {
  if (does === 'waits') return [id];
  // The browser may find the pressed element gone, and give the page the focus.
  if (does.includes('at once')) return [target, null];
  if (target) return [target];
  return [does.includes('Tab') ? went : null];
}

/** The page of the table: two lists, and one more in card d. */
const tablePage = ({ drawn, library, by }) => {
  document.body.replaceChildren();
  let data = { todo: ['c', 'b', 'a'], done: ['d', 'e'], in: ['x', 'y'] };
  const grips = by === 'touch';
  const view = document.createElement('div');
  const field = document.createElement('input');
  const button = document.createElement('button');
  button.textContent = 'Redraw';
  document.body.append(field, button, view);
  // Where the user is: at the item that was moved last or gone to since.
  const seen = { at: null, wrong: [], went: undefined, moves: [] };
  const itemAt = element => element?.closest?.('li')?.dataset.sortId ?? null;
  /** What the next key would act on. */
  const reach = () => {
    let hit = null;
    const on = event => {
      const item = event.target.closest('li');
      if (item && event.target === (grips ? item.querySelector('.grip') : item))
        hit = item.dataset.sortId;
    };
    window.addEventListener('keydown', on, true);
    document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })
    );
    window.removeEventListener('keydown', on, true);
    return hit;
  };
  const probe = when => {
    const hit = reach();
    if (hit !== null && hit !== seen.at) seen.wrong.push([when, hit, seen.at]);
    return hit;
  };
  const end = new AbortController();
  window.endTable?.abort();
  window.endTable = end;
  const options = { capture: true, signal: end.signal };
  let tab = false;
  /** The browser moves the focus after a press, before any key can come. */
  let pressing = false;
  window.addEventListener(
    'pointerdown',
    event => {
      if (!event.target.closest('dialog')) seen.at = itemAt(event.target);
    },
    options
  );
  window.addEventListener(
    'keydown',
    event => {
      if (event.key !== 'Tab' || event.target.closest?.('dialog')) return;
      tab = true;
      seen.at = null;
      setTimeout(() => (tab = false));
    },
    options
  );
  window.addEventListener(
    'focusin',
    event => {
      if (!tab) return;
      seen.at = itemAt(event.target);
      seen.went = seen.at;
    },
    options
  );

  let shown = data;
  let root;
  const { createElement: h, html } = window;
  const lit = items => {
    const card = id =>
      html`<li data-sort-id=${id}>
        ${grips ? html`<b class="grip">=</b>` : ''}${id}${
          id === 'd'
            ? html`<ul id="in">
                ${items(shown.in, card)}
              </ul>`
            : ''
        }
      </li>`;
    render(
      html`<ul id="todo">
          ${items(shown.todo, card)}
        </ul>
        <ul id="done">
          ${items(shown.done, card)}
        </ul>`,
      view
    );
  };
  const inner = document.createElement('ul');
  inner.id = 'in';
  const ways = {
    replaceChildren() {
      const card = id => {
        const item = document.createElement('li');
        item.dataset.sortId = id;
        item.innerHTML = (grips ? '<b class="grip">=</b>' : '') + id;
        if (id === 'd') item.append(inner);
        return item;
      };
      if (!view.firstChild)
        view.innerHTML = '<ul id="todo"></ul><ul id="done"></ul>';
      for (const name of ['in', 'todo', 'done'])
        (name === 'in'
          ? inner
          : view.querySelector('#' + name)
        ).replaceChildren(...shown[name].map(card));
    },
    'Lit repeat': () => lit((ids, card) => repeat(ids, id => id, card)),
    'React without keys': () => ways.React(false),
    'Lit without keys': () => lit((ids, card) => ids.map(card)),
    React(keys = true) {
      root ??= createRoot(view);
      const card = (id, index) =>
        h(
          'li',
          { key: keys ? id : index, 'data-sort-id': id },
          grips ? h('b', { className: 'grip' }, '=') : null,
          id,
          id === 'd' ? h('ul', { id: 'in' }, shown.in.map(card)) : null
        );
      root.render(
        ['todo', 'done'].map(id =>
          h('ul', { key: id, id }, shown[id].map(card))
        )
      );
    },
  };
  const draw = () => {
    shown = structuredClone(data);
    ways[library]();
  };
  const idsIn = list =>
    [...(list?.children ?? [])]
      .filter(at => at.localName === 'li' && !at.matches('.ext-sort-preview'))
      .map(at => at.dataset.sortId)
      .join();
  /** Until the page shows it, which React does a little later. */
  const settled = async () => {
    const done = () =>
      Object.entries(shown).every(
        ([id, ids]) => idsIn(view.querySelector('#' + id)) === ids.join()
      );
    for (let left = 400; !done(); left--) {
      if (!left) throw new Error('never drawn');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await new Promise(resolve => setTimeout(resolve));
  };
  let go;
  const gone = new Promise(resolve => (go = resolve));
  const without = id =>
    Object.fromEntries(
      Object.entries(data).map(([name, ids]) => [
        name,
        ids.filter(other => other !== id),
      ])
    );
  async function onMove(id, to) {
    seen.at = id;
    seen.moves.push([id, to.container]);
    const change = () => {
      data = without(id);
      const ids = data[to.container];
      ids.splice(to.before ? ids.indexOf(to.before) : ids.length, 0, id);
    };
    const asks = drawn.includes('confirmation');
    if (asks && !(await ui.confirm('Move it?'))) return;
    if (drawn === 'in two steps') {
      data = without(id);
      draw();
    } else change();
    if (/^(at once|twice|after)/.test(drawn)) draw();
    if (/late|twice|steps/.test(drawn)) {
      await gone;
      if (drawn === 'in two steps') change();
      draw();
    }
  }
  button.onclick = draw;
  window.cell = {
    reach: () => probe('at the end'),
    seen: () => seen,
    settled,
    async go() {
      go();
      await gone;
      await new Promise(resolve => setTimeout(resolve));
      await settled();
      probe('after the redraw');
    },
    async again() {
      draw();
      await settled();
      return probe('after one more redraw');
    },
    redrawOnPress() {
      const press = () => {
        pressing = true;
        setTimeout(() => (pressing = false));
        draw();
      };
      window.addEventListener('mousedown', press, { once: true });
    },
  };
  draw();
  return settled().then(() => {
    for (const list of window.tableLists ?? []) list.dispose();
    window.tableLists = ['todo', 'done', 'in'].map(id =>
      ui.sortable(view.querySelector('#' + id), {
        items: 'li',
        group: 'board',
        handle: grips ? '.grip' : undefined,
        onMove,
      })
    );
    // After the lists have seen the change, and before any key can come.
    const observer = new MutationObserver(() => {
      if (pressing) setTimeout(() => probe('after a press'));
      else probe('at a change');
    });
    observer.observe(view, {
      childList: true,
      subtree: true,
      attributeFilter: ['data-sort-id'],
    });
    end.signal.addEventListener('abort', () => observer.disconnect());
  });
};

async function runCell(page, context, cell) {
  const { by, id, list, drawn, does, target } = cell;
  const at = id =>
    page.locator(
      `li[data-sort-id="${id}"]:not(.ext-sort-preview)` +
        (by === 'touch' ? ' > .grip' : '')
    );
  const point = async (id, high) => {
    const box = await at(id).boundingBox();
    return { x: box.x + 6, y: high ? box.y + 4 : box.y + box.height - 3 };
  };
  await page.evaluate(tablePage, cell);
  if (by === 'keyboard') {
    await at(id).focus();
    const keys =
      id === 'x'
        ? ['ArrowDown']
        : { todo: ['ArrowUp'], done: ['ArrowRight'] }[list];
    // The list in the card is the one after the list of that card.
    for (const key of [' ', ...(keys ?? ['ArrowRight', 'ArrowRight']), ' '])
      await page.keyboard.press(key);
  } else {
    const from = await point(id, true);
    const to = await (id === 'x'
      ? point('y', false)
      : point({ todo: 'b', done: 'e', in: 'y' }[list], true));
    if (by === 'mouse') {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 3 });
      await page.mouse.up();
    } else {
      const hand = await finger(page, context);
      await hand.down(from.x, from.y);
      await slide(hand, from, to);
      await hand.up();
    }
    // A click right after the drop is taken for a part of the drag.
    await page.waitForTimeout(60);
  }
  if (drawn.includes('confirmation')) {
    const ok = page.locator('dialog .ext-accept');
    if (by === 'keyboard') {
      await ok.waitFor();
      await page.keyboard.press('Enter');
    } else if (by === 'mouse') await ok.click();
    else await ok.tap();
  }
  await page.evaluate(() => cell.settled());
  const press = async (locator, position) =>
    by === 'touch' ? locator.tap() : locator.click({ position });
  if (does.includes('at once')) await page.evaluate(() => cell.redrawOnPress());
  if (target) await press(at(target), { x: 5, y: 5 });
  else if (does === 'clicks a field') await press(page.locator('input'));
  else if (does.includes('button')) await press(page.locator('button'));
  else if (does.includes('Tab')) await page.keyboard.press(does.slice(8));
  await page.evaluate(() => cell.settled());
  await page.evaluate(() => cell.reach());
  await page.evaluate(() => cell.go());
  const focus = await page.evaluate(() => cell.again());
  const { wrong, went, moves } = await page.evaluate(() => cell.seen());
  assert.deepEqual(moves, [[id, list]], 'the move');
  assert.deepEqual(wrong, [], 'an item that the user is not on gets a key');
  const expected = expectedOf(cell, went ?? null);
  assert(
    expected.includes(focus),
    `the focus is on ${focus}, not on ${expected.join(' or ')}`
  );
  return focus;
}

if (cells.length) {
  const started = Date.now();
  const total = cells.length;
  const ended = {};
  const bad = [];
  const size = Number(process.env.BA_PAGES ?? (isWebKit ? 4 : 24));
  const others = await Promise.all(
    Array.from({ length: Math.ceil(size / 8) }, () =>
      (isWebKit ? webkit : chromium).launch()
    )
  );
  await Promise.all(
    Array.from({ length: size }, async (_, index) => {
      let page;
      let context;
      const open = async () => {
        await context?.close();
        context = await others[index % others.length].newContext({
          viewport: { width: 1000, height: 700 },
          hasTouch: true,
        });
        page = await context.newPage();
        page.setDefaultTimeout(isWebKit ? 20_000 : 8000);
        await page.route('**/*', route =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html data-theme="light"><meta charset="utf-8"><style>li { padding: 10px; width: 200px }</style><body></body>',
          })
        );
        await page.goto('http://localhost/');
        for (const content of [script, libraries[0].text])
          await page.addScriptTag({ content });
      };
      await open();
      for (let cell = cells.shift(); cell; cell = cells.shift()) {
        try {
          const focus = await runCell(page, context, cell);
          const key = `${cell.does}: ${focus === null ? 'the page' : 'the item'}`;
          ended[key] = (ended[key] ?? 0) + 1;
        } catch (error) {
          bad.push(cell.name);
          failures.push(cell.name);
          if (bad.length <= 40)
            console.error('not ok', cell.name, String(error).slice(0, 400));
          await open();
        }
      }
      await context.close();
    })
  );
  await Promise.all(others.map(browser => browser.close()));
  console.log('Where the focus was in the end:', ended);
  console.log(
    `${bad.length ? 'not ok' : 'ok'} table: ${total - bad.length} of ${total} in ${Math.round((Date.now() - started) / 1000)} s`
  );
}

await browser.close();
if (failures.length) {
  console.log(failures.length, 'failed');
  process.exit(1);
}
console.log('All passed');
