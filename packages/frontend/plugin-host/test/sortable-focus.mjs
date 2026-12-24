// Where the focus is in lists of ctx.ui.sortable, as plugins write them: plain
// DOM, Lit and React, with and without keys. After each change of the page, no
// key may reach an item that the user is not on. Add --webkit for the other
// engine, and BA_ONLY=<part of a name> to run some cases.
import assert from 'node:assert/strict';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

import { script } from './ui-bundle.mjs';

const isWebKit = process.argv.includes('--webkit');
const only = process.env.BA_ONLY ?? '';
const size = Number(process.env.BA_PAGES ?? (isWebKit ? 4 : 24));
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { html, render } from 'lit';
      import { repeat } from 'lit/directives/repeat.js';
      import { createElement, useEffect, useRef } from 'react';
      import { flushSync } from 'react-dom';
      import { createRoot } from 'react-dom/client';
      Object.assign(window, { html, render, repeat, createElement, useEffect, useRef, flushSync, createRoot });
    `,
    resolveDir: import.meta.dirname,
  },
  bundle: true,
  format: 'iife',
  write: false,
  logLevel: 'error',
  nodePaths: ['../../core/node_modules', '../../../../node_modules'].map(
    path => new URL(path, import.meta.url).pathname
  ),
  define: { 'process.env.NODE_ENV': '"production"' },
});

const plain = 'plain DOM';
const lit = 'Lit with keys';
const litBare = 'Lit without keys';
const react = 'React with keys';
const reactBare = 'React without keys';
const all = [plain, lit, litBare, react, reactBare];
const kept = [lit, react];
const bare = [litBare, reactBare];

/**
 * The page: the lists `todo` and `done`, and a field. `board.at` is the item
 * that the user is on, by what the test has done and not by what the host says.
 */
const setUp = ({
  way,
  lists = { todo: ['a', 'b', 'c', 'd'], done: ['x'] },
  grip,
  inner,
  attribute = 'data-sort-id',
  again,
  shadow,
  panel,
  focusable,
  swap,
}) => {
  const field = document.createElement('input');
  field.id = 'field';
  const view = document.createElement('div');
  let root = document.body;
  if (panel) {
    root = document.createElement('div');
    root.setAttribute('role', 'dialog');
    root.innerHTML = '<button id="beside">Beside</button>';
    document.body.append(root);
  }
  document.body.prepend(field);
  if (shadow) {
    const host = document.createElement('div');
    root.append(host);
    root = host.attachShadow({ mode: shadow });
    const style = document.createElement('style');
    style.textContent = 'li { padding: 10px; width: 200px }';
    root.append(style);
  }
  root.append(view);
  const names = Object.keys(lists);
  const board = {
    data: lists,
    texts: {},
    pressed: [],
    deleted: [],
    moves: [],
    wrong: [],
    at: null,
    selected: undefined,
    group: 'board',
    /** Changes the data and draws, unless a case says otherwise. */
    onMove: (id, to, change) => change(),
    list: name => view.querySelector(`[data-list="${name}"]`),
    li: (id, name) =>
      [...(name ? board.list(name) : view).querySelectorAll('li')].find(
        item => item.getAttribute(attribute) === id
      ),
    active() {
      let at = document.activeElement;
      if (shadow && root.activeElement) at = root.activeElement;
      return at;
    },
    /** The item that a key would reach, or act on by a button or field in it. */
    reach: () => board.active().closest('li')?.getAttribute(attribute) ?? null,
    where() {
      const at = board.active();
      return board.reach() ?? (at === document.body ? null : at.id);
    },
    probe() {
      const id = board.reach();
      if (id !== null && id !== board.at) board.wrong.push([id, board.at]);
    },
    without: id =>
      names.forEach(name => {
        board.data[name] = board.data[name].filter(other => other !== id);
      }),
    put(id, { container, before }) {
      board.without(id);
      const ids = board.data[container];
      ids.splice(before ? ids.indexOf(before) : ids.length, 0, id);
    },
  };
  const attributes = { [attribute]: '' };
  const on = event => board.on?.(event);
  const plainItem = id => {
    const item = document.createElement('li');
    item.setAttribute(attribute, id);
    if (focusable) item.tabIndex = 0;
    if (grip)
      item.append(
        Object.assign(document.createElement('button'), {
          className: 'grip',
          textContent: '=',
        })
      );
    item.append(id);
    if (inner) {
      const text = document.createElement('input');
      text.value = board.texts[id] ?? '';
      text.oninput = () => (board.texts[id] = text.value);
      const act = document.createElement('button');
      act.className = 'act';
      act.onclick = () => board.pressed.push(id);
      item.append(text, act);
    }
    for (const type of ['blur', 'focus']) item.addEventListener(type, on);
    return item;
  };
  const litItem = id => {
    const more = html`${
      grip ? html`<button class="grip">=</button>` : ''
    }${id}${
      inner
        ? html`<input
              .value=${board.texts[id] ?? ''}
              @input=${event => (board.texts[id] = event.target.value)}
            /><button
              class="act"
              @click=${() => board.pressed.push(id)}
            ></button>`
        : ''
    }`;
    // One template with each attribute, as Lit takes no names from outside.
    if (swap && id === board.selected)
      return html`<li class="open" data-sort-id=${id} @blur=${on}>
        <b>${id}</b> open
      </li>`;
    if (attribute === 'id') return html`<li id=${id} @blur=${on}>${more}</li>`;
    return focusable
      ? html`<li tabindex="0" data-sort-id=${id} @blur=${on} @focus=${on}>
          ${more}
        </li>`
      : html`<li data-sort-id=${id} @blur=${on} @focus=${on}>${more}</li>`;
  };
  const h = window.createElement;
  const reactItem = (id, index) =>
    h(
      'li',
      {
        key: way.includes('without')
          ? index
          : swap && id === board.selected
            ? id + ' open'
            : id,
        [attribute]: id,
        tabIndex: focusable ? 0 : undefined,
        onBlur: on,
        onFocus: on,
      },
      grip ? h('button', { className: 'grip' }, '=') : null,
      id,
      inner
        ? [
            h('input', {
              key: 1,
              value: board.texts[id] ?? '',
              onChange: event => {
                board.texts[id] = event.target.value;
                board.draw();
              },
            }),
            h('button', {
              key: 2,
              className: 'act',
              onClick: () => board.pressed.push(id),
            }),
          ]
        : null
    );
  const register = (element, name) =>
    ui.sortable(element, {
      items: 'li',
      id: name,
      group: board.group,
      handle: grip ? '.grip' : undefined,
      onMove(id, to) {
        board.at = id;
        board.moves.push([id, to.container]);
        return board.onMove(id, to, () => {
          board.put(id, to);
          board.draw();
        });
      },
    });
  let registered = {};
  let reactRoot;
  function List({ name, ids }) {
    const ref = useRef(null);
    const change = again ? ids : undefined;
    useEffect(() => {
      const list = register(ref.current, name);
      registered[name] = list;
      return () => list.dispose();
    }, [name, change]);
    return h('ul', { ref, 'data-list': name }, ids.map(reactItem));
  }
  const paint = name => {
    const ids = board.data[name];
    if (way === 'plain DOM')
      board.list(name).replaceChildren(...ids.map(plainItem));
    else
      render(
        html`${
          way.includes('with keys')
            ? repeat(ids, id => id, litItem)
            : ids.map(litItem)
        }`,
        board.list(name)
      );
  };
  board.draw = (...some) => {
    if (way.startsWith('React')) {
      const shown = (board.shown ??= {});
      for (const name of some.length ? some : names)
        shown[name] = [...board.data[name]];
      reactRoot ??= createRoot(view);
      flushSync(() =>
        reactRoot.render(
          names.map(name => h(List, { key: name, name, ids: shown[name] }))
        )
      );
    } else {
      for (const name of some.length ? some : names) paint(name);
      if (again && registered.todo) board.register();
    }
  };
  board.register = () => {
    for (const list of Object.values(registered)) list.dispose();
    for (const name of names)
      registered[name] = register(board.list(name), name);
  };
  board.dispose = (name = '') => {
    for (const [other, list] of Object.entries(registered))
      if (other.includes(name)) list.dispose();
  };
  window.board = board;
  if (!way.startsWith('React')) {
    for (const name of names) {
      const element = document.createElement('ul');
      element.dataset.list = name;
      view.append(element);
    }
    board.draw();
    board.register();
  } else board.draw();
  delete attributes[attribute];
  window.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Where the user goes by the next press or key.
  for (const type of ['pointerdown', 'keydown'])
    window.addEventListener(
      type,
      () => {
        if (board.next) board.at = board.next.id;
        board.next = undefined;
      },
      true
    );
  // Keys come between tasks: check in each of them that follows a change. A
  // check that is late on a slow machine is the one of that later moment.
  const probe = () => setTimeout(() => board.probe());
  new MutationObserver(probe).observe(view, {
    childList: true,
    subtree: true,
    attributes: true,
  });
  view.addEventListener('focusin', probe);
};

const cases = [];
/** `run` gets the page's helpers and returns what is to be checked. */
function add(name, ways, options, run, expected, last) {
  for (const way of ways) {
    const title = `${name}, ${way}`;
    if (title.includes(only))
      cases.push({ title, way, options, run, expected, last });
  }
}
/** What the test does as the user or in the page. */
const hands = page => {
  const self = {
    page,
    run: (code, value) => page.evaluate(code, value),
    /** The user is on this item from now on. */
    at: id => page.evaluate(id => void (board.at = id), id),
    /** The next press or key takes the user to this item. */
    soon: id => page.evaluate(id => void (board.next = { id }), id),
    async focus(id, part) {
      await page.evaluate(
        ([id, part]) => {
          board.at = id;
          const item = board.li(id);
          (part ? item.querySelector(part) : item).focus();
        },
        [id, part]
      );
    },
    async keys(...keys) {
      for (const key of keys) await page.keyboard.press(key);
    },
    async click(id, part) {
      await self.soon(id);
      const box = await page.evaluateHandle(
        ([id, part]) =>
          part ? board.li(id).querySelector(part) : board.li(id),
        [id, part]
      );
      await box.click(part ? {} : { position: { x: 5, y: 5 } });
    },
    async clickOn(selector) {
      await self.soon(null);
      await page.locator(selector).click();
    },
    async clickPage() {
      await self.soon(null);
      await page.mouse.click(900, 650);
    },
    /** Item a goes behind c, or to the other list. */
    async move(key = 'ArrowDown', part) {
      await self.focus('a', part);
      await self.keys(' ', key, ...(key === 'ArrowDown' ? [key] : []), ' ');
    },
    wait: ms => page.waitForTimeout(ms),
    /**
     * A list that is registered again at once takes the user's place over. Wait
     * until the host has given up the place of one that is gone.
     */
    gone: () =>
      page.waitForFunction(() =>
        [...document.querySelectorAll('li, li *')].every(
          element => !Object.hasOwn(element, 'blur')
        )
      ),
    /** Turn the wheel, and wait until the page is where that takes it. */
    async scroll(by) {
      await page.mouse.move(500, 300);
      const to = await self.run(by => Math.max(0, scrollY + by), by);
      await page.mouse.wheel(0, by);
      const there = page.waitForFunction(to => scrollY === to, to);
      await there.catch(() => assert.fail(`the page does not get to ${to}`));
      return to;
    },
    where: async () => {
      await page.waitForTimeout(30);
      return page.evaluate(() => board.where());
    },
  };
  return self;
};

// The user leaves an item, and the plugin draws the list at that moment.
for (const event of [
  'blur of the item',
  'blur in capture',
  'blur on the document',
  'focusout before',
  'focusout after',
])
  for (const [goes, where] of Object.entries({
    'presses Tab': ['b', null],
    'presses Tab five times': ['x', 'field', null],
    'clicks a field': 'field',
    'clicks the page': null,
    'clicks another item': ['c', null],
  }))
    add(
      `a redraw on ${event}, the user ${goes}`,
      all,
      { focusable: true },
      async ({
        focus,
        keys,
        click,
        clickOn,
        clickPage,
        soon,
        run,
        where,
        page,
      }) => {
        await run(event => {
          const list = board.list('todo');
          const draw = () => board.draw();
          if (event.startsWith('blur of'))
            board.on = event => event.type === 'blur' && draw();
          else if (event.startsWith('blur in'))
            list.addEventListener('blur', draw, true);
          else if (event.startsWith('blur on'))
            document.addEventListener('blur', draw, true);
          else {
            // Listeners of the same element are called in their order.
            if (event.endsWith('before')) board.dispose();
            list.addEventListener('focusout', draw);
            if (event.endsWith('before')) board.register();
          }
        }, event);
        await focus('a');
        if (goes === 'presses Tab') {
          await soon('b');
          await keys('Tab');
        } else if (goes.startsWith('presses')) {
          // Which item the browser finds differs, but each Tab leads to one at
          // most, and nothing else takes the user to another.
          await run(() => {
            let tab = false;
            for (const type of ['keydown', 'keyup'])
              window.addEventListener(
                type,
                () => (tab = type === 'keydown'),
                true
              );
            document.addEventListener(
              'focus',
              () => {
                if (tab) board.at = board.reach();
                tab = false;
              },
              true
            );
          });
          await keys('Tab', 'Tab', 'Tab', 'Tab', 'Tab');
        } else if (goes.endsWith('field')) {
          await clickOn('#field');
          await page.keyboard.type('hi');
          assert.equal(await page.locator('#field').inputValue(), 'hi');
        } else if (goes.endsWith('page')) await clickPage();
        else await click('c');
        return where();
      },
      () => where
    );
add(
  'an open card that closes on blur, the user clicks a field',
  [lit, react],
  { swap: true },
  async ({ click, clickOn, run, where, page }) => {
    await run(() => {
      board.list('todo').addEventListener('click', event => {
        board.selected = event.target.closest('li').dataset.sortId;
        board.draw();
      });
      board.on = event => {
        if (event.type !== 'blur' || !board.selected) return;
        board.selected = undefined;
        board.draw();
      };
    });
    await click('b');
    assert.equal(await where(), 'b');
    await clickOn('#field');
    await page.keyboard.type('hi');
    assert.equal(await page.locator('#field').inputValue(), 'hi');
    return where();
  },
  () => 'field'
);

// The plugin takes the focus away, or gives it to an item.
for (const order of ['blur, then draw', 'draw, then blur'])
  add(
    `Escape: ${order}`,
    all,
    {},
    async ({ focus, soon, keys, run, where }) => {
      await run(order => {
        board.list('todo').addEventListener('keydown', event => {
          if (event.key !== 'Escape') return;
          board.data.todo.push('new');
          if (order.startsWith('blur')) {
            event.target.blur();
            board.draw();
          } else {
            board.draw();
            event.target.blur();
          }
        });
      }, order);
      await focus('b');
      await soon(null);
      await keys('Escape');
      return where();
    },
    () => null
  );
for (const how of ['by arrow keys of the plugin', 'without an event'])
  for (const late of [true, false])
    add(
      `the user goes to b ${how}, then ${late ? 'a move is drawn' : 'another item is added'}`,
      all,
      {},
      async ({ focus, soon, keys, move, run, wait, where }) => {
        await run(late => {
          if (late)
            board.onMove = (id, to, change) =>
              new Promise(end => {
                board.finish = () => {
                  change();
                  end();
                };
              });
          board.list('todo').addEventListener('keydown', event => {
            if (event.key === 'ArrowDown' && !event.defaultPrevented)
              event.target.nextElementSibling.focus();
          });
        }, late);
        if (late) await move();
        else await focus('a');
        await soon('b');
        if (how.startsWith('by')) await keys('ArrowDown');
        else
          await run(() => {
            board.at = 'b';
            board.li('b').focus();
          });
        assert.equal(await where(), 'b');
        await run(late => {
          if (late) return board.finish();
          board.data.todo.unshift('new');
          board.draw();
        }, late);
        await wait(100);
        return where();
      },
      () => 'b'
    );
add(
  'the plugin deletes the item and focuses the next one',
  all,
  { focusable: true },
  async ({ focus, keys, run, where }) => {
    await run(() =>
      board.list('todo').addEventListener('keydown', event => {
        if (event.key !== 'Delete') return;
        board.without('a');
        board.draw();
        board.at = 'b';
        board.li('b').focus();
      })
    );
    await focus('a');
    await keys('Delete');
    return where();
  },
  () => 'b'
);
add(
  'the user filters in a field and goes to the first item',
  all,
  { focusable: true },
  async ({ focus, clickOn, soon, keys, run, where }) => {
    await run(() =>
      document.querySelector('#field').addEventListener('keydown', event => {
        if (event.key === 'ArrowDown') board.li('c').focus();
        else {
          board.data.todo = ['c', 'd'];
          board.draw();
        }
      })
    );
    await focus('a');
    await clickOn('#field');
    await keys('c');
    await soon('c');
    await keys('ArrowDown');
    return where();
  },
  () => 'c'
);
for (const when of ['at once', 'a microtask later'])
  add(
    `a redraw on each focus, ${when}`,
    all,
    {},
    async ({ focus, run, where }) => {
      await run(when => {
        board.on = event => {
          if (event.type !== 'focus') return;
          if (when === 'at once') board.draw();
          else queueMicrotask(() => board.draw());
        };
      }, when);
      await focus('b');
      return where();
    },
    () => ['b', null],
    'may lose it'
  );

// Something is open over the list and gives the focus back when it closes.
const asks = {
  confirm: 'ui.confirm',
  'panel, close, draw': 'a panel that closes first',
  'panel, draw, close': 'a panel that closes after drawing',
  'panel, draw, end, close': 'a panel that closes long after drawing',
  'modal, draw, end, close': 'a modal dialog that fades out',
  'static, draw, end, close': 'a modal dialog that was in the page',
  'role, draw, end, close': 'an element with the role of a dialog',
  'popover, draw, end, close': 'a popover',
};
/** Opens what asks, and does the rest once its button is pressed. */
const askIn = ([kind, ...steps]) => {
  const fixed = document.createElement('dialog');
  if (kind === 'static') document.body.append(fixed);
  window.ask = work =>
    new Promise(end => {
      const button = document.createElement('button');
      button.id = 'ok';
      button.textContent = 'OK';
      const back = document.activeElement;
      let close;
      if (kind === 'panel') {
        const panel = ui.openPanel('Question', element => {
          element.append(button);
        });
        close = () => panel.close();
      } else {
        const box =
          kind === 'static'
            ? fixed
            : document.createElement(kind === 'modal' ? 'dialog' : 'div');
        box.append(button);
        document.body.append(box);
        if (box.showModal) box.showModal();
        else if (kind === 'role') box.setAttribute('role', 'dialog');
        else {
          box.popover = 'auto';
          box.showPopover();
        }
        close = () => {
          if (box.showModal) box.close();
          else if (kind === 'role') back.focus();
          else box.hidePopover();
          box.remove();
        };
      }
      button.focus();
      button.onclick = async () => {
        for (const step of steps) {
          if (step === 'draw') work();
          else if (step === 'close') close();
          else {
            end();
            await sleep(100);
          }
        }
        end();
      };
    });
};
for (const [kind, name] of Object.entries(asks)) {
  const start = async ({ run }) => {
    if (kind === 'confirm')
      await run(() => {
        window.ask = async work => {
          if (await ui.confirm('Sure?')) work();
        };
      });
    else await run(askIn, kind.split(', '));
  };
  const answer = async ({ page, wait, where }, by) => {
    const ok = page.locator(kind === 'confirm' ? '.ext-accept' : '#ok');
    await ok.waitFor();
    if (by === 'click') await ok.click();
    else await page.keyboard.press('Enter');
    await wait(250);
    return where();
  };
  for (const by of ['click', 'Enter'])
    add(
      `a move that is confirmed by ${by} in ${name}`,
      all,
      {},
      async tools => {
        await start(tools);
        await tools.run(() => {
          board.onMove = (id, to, change) => ask(change);
        });
        await tools.move();
        return answer(tools, by);
      },
      () => 'a'
    );
  // Without a move, only an element that is still there gets the focus back.
  add(
    `an item that is renamed, and so sorted, in ${name}`,
    all,
    {},
    async tools => {
      await start(tools);
      await tools.focus('a');
      await tools.run(() => {
        void ask(() => {
          board.put('a', { container: 'todo', before: 'd' });
          board.draw();
        });
      });
      return answer(tools, 'Enter');
    },
    way =>
      way !== plain || kind === 'confirm' || kind === 'panel, close, draw'
        ? 'a'
        : null
  );
  add(
    `an item that is deleted in ${name}`,
    all,
    {},
    async tools => {
      await start(tools);
      await tools.focus('a');
      await tools.run(() => {
        void ask(() => {
          board.without('a');
          board.draw();
        });
      });
      return answer(tools, 'Enter');
    },
    () => null
  );
}
add(
  'an item that is deleted in a dialog, and the plugin focuses the next one',
  all,
  { focusable: true },
  async ({ run, focus, page, where }) => {
    await run(askIn, ['modal', 'draw', 'close']);
    await focus('a');
    await run(() => {
      void ask(() => {
        board.without('a');
        board.draw();
      }).then(() => {
        board.at = 'b';
        board.li('b').focus();
      });
    });
    await page.locator('#ok').waitFor();
    await page.keyboard.press('Enter');
    return where();
  },
  // WebKit refuses the focus right after a dialog whose opener is gone.
  way => (way === plain && isWebKit ? ['b', null] : 'b')
);
add(
  'a press beside the list in its own panel is no question',
  all,
  { panel: true, focusable: true },
  async ({ focus, at, clickOn, run, where }) => {
    await focus('a');
    await clickOn('#beside');
    await run(() => {
      board.data.todo.unshift('new');
      board.draw();
    });
    await at('new');
    await run(() => board.li('new').focus());
    return where();
  },
  () => 'new'
);
add(
  'the same in a panel around a shadow root',
  all,
  { panel: true, focusable: true, shadow: 'open' },
  async ({ focus, at, clickOn, run, where }) => {
    await focus('a');
    await clickOn('#beside');
    await run(() => {
      board.data.todo.unshift('new');
      board.draw();
    });
    await at('new');
    await run(() => board.li('new').focus());
    return where();
  },
  () => 'new'
);

// Libraries that register the list again after each change.
for (const grip of [true, false])
  for (const [change, expected] of Object.entries({
    'a move': 'a',
    'a late move': 'a',
    'a new item': 'a',
    'a deletion': null,
  }))
    add(
      `a list that is registered again, ${change}${grip ? ', with a button as handle' : ''}`,
      all,
      { again: true, grip },
      async ({ focus, move, run, wait, where }) => {
        await run(late => {
          if (late)
            board.onMove = async (id, to, change) => {
              await sleep(100);
              change();
            };
          window.events = 0;
          for (const type of ['blur', 'focus'])
            window.addEventListener(type, () => events++, true);
        }, change === 'a late move');
        const part = grip ? '.grip' : undefined;
        if (change.endsWith('move')) await move('ArrowDown', part);
        else {
          await focus('a', part);
          await run(change => {
            if (change === 'a new item') board.data.todo.push('new');
            else board.without('a');
            events = 0;
            board.draw();
          }, change);
          // What a plugin does on them could start all over again.
          if (
            change === 'a new item' &&
            (await run(() => board.li('a').isConnected))
          )
            assert((await run(() => events)) <= 2);
        }
        await wait(200);
        const at = await where();
        // The list still works, and is left clean once it is gone.
        if (at) {
          await run(() => (board.moves.length = 0));
          await focus('b', part);
          await move('ArrowUp', part);
          await wait(200);
        }
        return at;
      },
      () => expected
    );
add(
  'the marks of a list are gone with it',
  all,
  {},
  async ({ focus, gone, run }) => {
    await focus('a');
    const own = () => run(() => Object.hasOwn(board.li('a'), 'blur'));
    assert.equal(await own(), true);
    await run(() => board.dispose());
    await gone();
    return run(
      () =>
        document.querySelectorAll(
          '[data-ext-sort],[tabindex],[aria-describedby],.ext-unseen'
        ).length || null
    );
  },
  () => null,
  'no list'
);

// Changes of the data by others, or without a move.
add(
  'another person deletes the item',
  all,
  {},
  async ({ focus, run, keys, where }) => {
    await run(() =>
      window.addEventListener('keydown', event => {
        const id = event.target.closest?.('li')?.dataset.sortId;
        if (event.key === 'Delete' && id) board.deleted.push(id);
      })
    );
    await focus('a');
    await run(() => {
      board.without('a');
      board.draw();
    });
    await keys('Delete');
    assert.deepEqual(await run(() => board.deleted), []);
    return where();
  },
  () => null
);
for (const apart of [true, false])
  add(
    `another person moves the item to the other list, drawn ${apart ? 'apart' : 'at once'}`,
    all,
    {},
    async ({ focus, run, wait, where }) => {
      await focus('a');
      await run(async apart => {
        board.put('a', { container: 'done' });
        board.draw('todo');
        if (apart) await sleep(50);
        board.draw('done');
      }, apart);
      await wait(50);
      return where();
    },
    () => null
  );
add(
  'another person turns the list around, and the IDs are in the id attribute',
  all,
  { attribute: 'id' },
  async ({ focus, run, where }) => {
    await focus('b');
    await run(() => {
      board.data.todo.reverse();
      board.draw();
    });
    return where();
  },
  () => 'b'
);
add(
  'the window loses the focus and another person adds an item',
  all,
  {},
  async ({ focus, run, where }) => {
    await focus('b');
    await run(async () => {
      // The browsers of a test never do this. When the user goes to another tab,
      // the element stays the active one, and the blur is one of the browser.
      const blur = new FocusEvent('blur');
      Object.defineProperty(blur, 'eventPhase', { value: 2 });
      board.li('b').dispatchEvent(blur);
      window.dispatchEvent(new FocusEvent('focus'));
      await sleep(0);
      board.data.todo.unshift('new');
      board.draw();
    });
    return where();
  },
  () => 'b'
);
add(
  'one of the lists changes, and the other one is gone at once',
  all,
  {},
  async ({ focus, run, where }) => {
    await focus('a');
    await run(() => {
      board.data.todo.reverse();
      board.draw('todo');
      board.dispose('done');
    });
    return where();
  },
  () => 'a'
);
add(
  'a moved item that has arrived is taken out, and drawn in the other list',
  all,
  {},
  async ({ move, run, wait, where }) => {
    await run(() => {
      board.onMove = (id, to, change) => {
        change();
        return new Promise(() => {});
      };
    });
    await move();
    await wait(50);
    await run(() => {
      board.at = null;
      board.without('a');
      board.draw();
    });
    await wait(50);
    await run(() => {
      board.put('a', { container: 'done' });
      board.draw();
    });
    return where();
  },
  () => null
);
add(
  'the same item in two lists of a group, one of which drops it',
  all,
  { lists: { todo: ['a', 'b'], done: ['a', 'b'] } },
  async ({ at, run, where }) => {
    await at('a');
    await run(() => board.li('a', 'done').focus());
    await run(() => {
      board.data.done = ['b'];
      board.draw('done');
    });
    return where();
  },
  () => null
);
add(
  'the same ID twice in a list that changes',
  kept,
  { lists: { todo: ['a', 'b'], done: ['x'] } },
  async ({ at, run }) => {
    await at('b');
    await run(() => {
      const [, twin] = board.list('todo').children;
      twin.dataset.sortId = 'a';
      board.at = 'a';
      twin.focus();
    });
    await run(async () => {
      board.list('todo').children[0].append('!');
      await sleep(20);
    });
    return run(() => [...board.list('todo').children].indexOf(board.active()));
  },
  () => 1,
  'an index'
);

add(
  'the focus is on an item that has a handle beside it, and an item is added',
  all,
  { grip: true, focusable: true },
  async ({ focus, run, where }) => {
    await focus('a');
    await run(() => {
      board.data.todo.unshift('new');
      board.draw();
    });
    const on = await run(() => board.active().localName);
    assert.equal(on, 'li');
    return where();
  },
  () => 'a'
);
add(
  'one of the lists is gone, and the other one changes',
  all,
  {},
  async ({ focus, run, where }) => {
    await focus('a');
    await run(() => {
      board.dispose('done');
      board.data.todo.reverse();
      board.draw();
    });
    return where();
  },
  () => 'a'
);
add(
  'a list that is registered again around each redraw',
  [plain, lit, litBare],
  {},
  async ({ focus, run, where }) => {
    await focus('a');
    await run(() => {
      board.dispose();
      board.data.todo.reverse();
      board.draw();
      board.register();
    });
    return where();
  },
  () => 'a'
);
add(
  'a script takes the focus away by the method of the browser',
  all,
  {},
  async ({ focus, run, where }) => {
    await focus('a');
    await run(() => {
      board.at = null;
      HTMLElement.prototype.blur.call(board.li('a'));
    });
    return where();
  },
  () => null
);
for (const goes of ['by Tab', 'by a press that the plugin takes'])
  add(
    `the user goes ${goes} to an element that had another item`,
    bare,
    { focusable: true },
    async ({ focus, soon, click, run, keys, page, wait, where }) => {
      await run(() => {
        const box = document.createElement('div');
        box.setAttribute('role', 'dialog');
        box.innerHTML = '<button id="ok">OK</button>';
        document.querySelector('#field').after(box);
      });
      if (goes === 'by Tab') {
        await focus('a');
        await soon(null);
        await page.locator('#ok').click();
      } else {
        await run(() =>
          board
            .list('todo')
            .addEventListener('mousedown', event => event.preventDefault())
        );
        await click('a');
        // Until the press is over, the focus goes to the item that was pressed.
        await wait(50);
      }
      await run(() => {
        board.data.todo.unshift('new');
        board.draw();
      });
      await soon('new');
      if (goes === 'by Tab') await keys('Tab');
      else
        await run(() => {
          board.at = 'new';
          board.li('new').focus();
        });
      return where();
    },
    () => 'new'
  );
add(
  'the user came by Tab, and a dialog is closed after a redraw',
  bare,
  { focusable: true },
  async ({ soon, run, keys, page, where }) => {
    await run(askIn, ['modal', 'draw', 'close']);
    await run(() => document.querySelector('#field').focus());
    await soon('a');
    await keys('Tab');
    await run(() => {
      void ask(() => {
        board.data.todo.reverse();
        board.draw();
      });
    });
    await page.locator('#ok').click();
    return where();
  },
  () => 'a'
);
add(
  'the user leaves the question about a move for the page',
  all,
  {},
  async ({ move, clickPage, run, page, where }) => {
    await run(askIn, ['role', 'close']);
    await run(() => {
      board.onMove = async (id, to, change) => {
        await ask();
        change();
      };
    });
    await move('ArrowRight');
    await page.locator('#ok').waitFor();
    await run(() => {
      board.without('a');
      board.draw();
    });
    await clickPage();
    await run(() => {
      board.put('a', { container: 'done' });
      board.draw();
    });
    return where();
  },
  () => null
);
add(
  'an item that is drawn 5 seconds after a move that began before the last one was done',
  all,
  {},
  async ({ move, focus, keys, run, page }) => {
    await run(() => {
      board.onMove = async (id, to) => {
        if (id === 'a') return new Promise(end => (board.end = end));
        board.without(id);
        board.draw();
        board.done = () => {
          board.put(id, to);
          board.draw();
        };
        return new Promise(() => {});
      };
    });
    await move();
    await focus('b');
    await keys(' ', 'ArrowDown', ' ');
    await run(() => board.end());
    await page.clock.runFor(5000);
    await run(() => board.done());
    await page.clock.runFor(100);
    return page.evaluate(() => board.where());
  },
  () => 'b'
);

// Then the browser tells of no mousedown, and the press would never end.
for (const then of ['presses a key', 'gets the focus elsewhere'])
  add(
    `a plugin takes the press on an item, and the user ${then}`,
    all,
    {},
    async ({ focus, click, keys, run, where }) => {
      await focus('a');
      await run(() => {
        board
          .list('todo')
          .addEventListener('pointerdown', event => event.preventDefault());
        // Nor does the press move the focus.
        board
          .list('todo')
          .addEventListener('mousedown', event => event.preventDefault());
      });
      await click('b');
      if (then === 'presses a key') {
        await focus('a');
        await click('b');
        // The user is still on the first item.
        await run(() => {
          board.at = 'a';
        });
        await keys('Shift');
      } else await focus('c');
      await run(() => {
        board.data.todo.reverse();
        board.draw();
      });
      return where();
    },
    () => (then === 'presses a key' ? 'a' : 'c')
  );

// One field for all items, which the plugin moves to the item that is edited.
for (const tag of ['input', 'textarea'])
  for (const by of [
    'a key',
    'a key and takes no methods',
    'a command',
    'a command with a dialog',
    'a dialog',
  ])
    add(
      `one ${tag} that goes from item to item by ${by}`,
      all,
      { inner: true },
      async ({ run, wait, page, where }) => {
        await run(
          ([tag, by]) => {
            const field = document.createElement(tag);
            field.id = 'shared';
            // Then the host hears of the focus only from the browser.
            if (by.endsWith('no methods')) Object.preventExtensions(field);
            const go = id => {
              board.at = id;
              board.li(id).append(field);
            };
            go('b');
            field.focus();
            if (by.startsWith('a key'))
              field.onkeydown = event => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                go('c');
                field.focus();
              };
            else if (by === 'a command')
              setTimeout(() => {
                go('c');
                field.focus();
              }, 20);
            else {
              const box = document.createElement('dialog');
              box.setAttribute('role', 'dialog');
              box.innerHTML = '<button id="ok">OK</button>';
              document.body.append(box);
              const native = by === 'a dialog';
              if (native) box.showModal();
              else box.show();
              box.firstChild.focus();
              box.firstChild.onclick = () => {
                go('c');
                // The plugin wants the item, or the browser gives the focus back.
                if (native) board.at = null;
                box.close();
                box.remove();
                if (!native) field.focus();
              };
            }
          },
          [tag, by]
        );
        if (by.startsWith('a key')) await page.keyboard.press('Enter');
        else if (by === 'a command') await wait(100);
        else await page.keyboard.press('Enter');
        if (by !== 'a dialog') {
          await wait(30);
          await page.keyboard.type('hi');
          assert.equal(await page.locator('#shared').inputValue(), 'hi');
        }
        return where();
      },
      () => (by === 'a dialog' ? null : 'c')
    );
add(
  'a dialog gives the focus back to a field after a redraw',
  all,
  { inner: true },
  async ({ focus, run, page, where }) => {
    await run(askIn, ['modal', 'draw', 'close']);
    await focus('b', 'input');
    await run(() => {
      void ask(() => {
        board.data.todo.unshift('new');
        board.draw();
      });
    });
    await page.locator('#ok').waitFor();
    await page.keyboard.press('Enter');
    return where();
  },
  way => (kept.includes(way) ? 'b' : null)
);
for (const has of ['a focus method that is read-only', 'no room for a method'])
  add(
    `an item with ${has}`,
    all,
    {},
    async ({ focus, run, where }) => {
      await run(has => {
        const { focus, blur } = HTMLElement.prototype;
        if (has.startsWith('a focus'))
          Object.defineProperties(HTMLLIElement.prototype, {
            focus: { value: focus },
            blur: { value: blur },
          });
        else
          for (const id of ['a', 'b']) Object.preventExtensions(board.li(id));
      }, has);
      await focus('a');
      await run(() => {
        board.data.todo.reverse();
        board.draw();
      });
      return where();
    },
    () => 'a'
  );
add(
  'an item that gets its own focus method while it has the focus',
  all,
  {},
  async ({ focus, run, where }) => {
    await focus('a');
    await run(() => {
      'use strict';
      const { focus } = HTMLElement.prototype;
      board.li('a').focus = function (options) {
        focus.call(this, options);
      };
      window.item = board.li('a');
    });
    await focus('b');
    assert(await run(() => Object.hasOwn(item, 'focus')));
    await focus('a');
    return where();
  },
  () => 'a'
);
// It does not take the focus, so the user goes from the item to its field.
for (const [first, press] of [
  ['its field', '#why'],
  ['its text', '#text'],
])
  add(
    `a question beside the list, the user presses ${first} and OK`,
    all,
    {},
    async ({ move, run, wait, page, where }) => {
      await run(() => {
        board.onMove = (id, to, change) =>
          new Promise(end => {
            const box = document.createElement('div');
            box.setAttribute('role', 'dialog');
            box.innerHTML =
              '<p id="text">Why?</p><input id="why"><button id="ok">OK</button>';
            document.body.append(box);
            box.lastChild.onclick = () => {
              box.remove();
              change();
              end();
            };
          });
        board.probe = () => {};
      });
      await move();
      await page.locator(press).click();
      await wait(50);
      if (press === '#why') {
        await page.keyboard.type('hi');
        assert.equal(await page.locator('#why').inputValue(), 'hi');
      }
      await page.locator('#ok').click();
      return where();
    },
    () => 'a'
  );
for (const type of ['focus', 'focusin'])
  add(
    `the ${type} event of an item draws it as selected, the user goes to it by Tab`,
    all,
    { focusable: true },
    async ({ focus, soon, keys, run, where }) => {
      await focus('a');
      await run(type => {
        board.list('todo').addEventListener(
          type,
          () => {
            const id = board.reach();
            if (id === board.selected) return;
            board.selected = id;
            board.draw();
          },
          true
        );
      }, type);
      await soon('b');
      await keys('Tab');
      return where();
    },
    () => 'b'
  );
// The host gives the focus back itself when what it opened closes. That is not
// the plugin's wish for the item that the element shows by then.
const opens = ['a panel', 'ui.confirm', 'a popover'];
const openIn = async ({ run }, what) => {
  await run(what => {
    window.open = async () => {
      if (what === 'ui.confirm') return ui.confirm('Sure?');
      const panel = ui.openPanel(
        'Card',
        element => {
          const ok = document.createElement('button');
          ok.id = 'ok';
          ok.onclick = () => panel.close();
          element.append(ok);
        },
        what === 'a popover' ? { presentation: 'popover', focus: true } : {}
      );
    };
  }, what);
};
const shut = async ({ page, wait, where }, what) => {
  await page.locator(what === 'ui.confirm' ? '.ext-accept' : '#ok').waitFor();
  await page.keyboard.press('Enter');
  await wait(100);
  return where();
};
for (const what of opens)
  for (const change of [
    'puts it first',
    'draws a new item',
    'draws the end first',
    'draws without the first one',
  ])
    add(
      `${what} closes, and the plugin ${change} as the item gets the focus`,
      all,
      { focusable: true },
      async tools => {
        const { focus, run } = tools;
        await openIn(tools, what);
        await focus('b');
        await run(change => {
          void open();
          board.list('todo').addEventListener(
            'focus',
            () => {
              const { todo } = board.data;
              const id = board.reach();
              if (change === 'puts it first') {
                if (todo[0] === id) return;
                board.data.todo = [id, ...todo.filter(other => other !== id)];
              } else if (board.selected) return;
              else if (change === 'draws a new item') todo.unshift('new');
              else if (change === 'draws the end first') todo.reverse();
              else todo.shift();
              board.selected = true;
              board.draw();
            },
            true
          );
        }, change);
        return shut(tools, what);
      },
      () => 'b'
    );
for (const what of [...opens, 'a menu', 'a message'])
  add(
    `one button goes to another item while ${what} is open`,
    all,
    { inner: true },
    async tools => {
      const { run, page, wait, where } = tools;
      if (opens.includes(what)) await openIn(tools, what);
      await run(what => {
        const button =
          what === 'a menu'
            ? ui.controls.menu('More', [{ label: 'One', onClick() {} }])
            : document.createElement('button');
        button.id = 'shared';
        board.at = 'b';
        board.li('b').append(button);
        button.focus();
        if (what === 'a menu') button.click();
        else if (what === 'a message')
          ui.notify('Done', { action: { label: 'Undo', run() {} } });
        else void open();
      }, what);
      const inside = opens.includes(what)
        ? page.locator(what === 'ui.confirm' ? '.ext-accept' : '#ok')
        : page.locator(
            what === 'a menu' ? '.ext-menu button' : '.ext-toast-action'
          );
      await inside.waitFor();
      if (what === 'a message') await inside.focus();
      await run(() => {
        board.at = null;
        board.li('c').append(document.querySelector('#shared'));
      });
      if (opens.includes(what)) return shut(tools, what);
      await page.keyboard.press(what === 'a menu' ? 'Escape' : 'Enter');
      await wait(100);
      return where();
    },
    () => null
  );
for (const what of opens) {
  for (const [tag, space] of [
    ['svg', 'http://www.w3.org/2000/svg'],
    ['math', 'http://www.w3.org/1998/Math/MathML'],
  ])
    add(
      `${what} over a drawing or formula in an item, ${tag}`,
      all,
      { inner: true },
      async tools => {
        const { run } = tools;
        await openIn(tools, what);
        await run(
          ([tag, space]) => {
            const svg = document.createElementNS(space, tag);
            // It needs a size to get the focus.
            svg.style.cssText = 'display: block; width: 20px; height: 20px';
            svg.setAttribute('tabindex', '0');
            board.at = 'b';
            board.li('b').append(svg);
            svg.focus();
            void open();
            board.data.todo.reverse();
            board.draw();
          },
          [tag, space]
        );
        return shut(tools, what);
      },
      way => (kept.includes(way) && what !== 'a popover' ? 'b' : null)
    );
  add(
    `${what} over a field that passes the focus on to what is inside`,
    all,
    { inner: true },
    async tools => {
      const { run } = tools;
      await openIn(tools, what);
      await run(() => {
        customElements.define(
          'x-field',
          class extends HTMLElement {
            text = document.createElement('input');
            constructor() {
              super();
              this.attachShadow({ mode: 'open' }).append(this.text);
            }
            focus(options) {
              this.text.focus(options);
            }
          }
        );
        const field = document.createElement('x-field');
        board.at = 'b';
        board.li('b').append(field);
        field.focus();
        void open();
      });
      const id = await shut(tools, what);
      await tools.page.keyboard.type('hi');
      const text = () => document.querySelector('x-field').text.value;
      assert.equal(await run(text), 'hi');
      return id;
    },
    () => 'b'
  );
}

// The user leaves a popover and comes back to it. Its list forgets the item,
// and the element that the popover was opened from can show another one.
for (const goes of ['by Tab', 'by a click that does not close it'])
  add(
    `the user leaves a popover ${goes} and comes back, and the list changes`,
    all,
    { focusable: true },
    async ({ focus, run, page, wait, where }) => {
      await run(() => {
        window.open = () => {
          const panel = ui.openPanel(
            'Card',
            element => {
              element.innerHTML = '<input id="in">';
            },
            { presentation: 'popover', focus: true }
          );
          panel.onBeforeClose(reason => reason !== 'backdrop');
        };
      });
      await focus('b');
      await run(() => {
        open();
        board.probed = board.probe;
        board.probe = () => {};
      });
      await page.locator('#in').click();
      const inside = () =>
        run(() => !!document.activeElement.closest('dialog'));
      if (goes === 'by Tab') {
        while (await inside()) await page.keyboard.press('Shift+Tab');
      } else await page.locator('#field').click();
      assert.equal(await inside(), false);
      await run(() => {
        board.data.todo.unshift('new');
        board.draw();
      });
      await wait(50);
      if (goes === 'by Tab') {
        for (let left = 20; left && !(await inside()); left--)
          await page.keyboard.press('Tab');
      } else await page.locator('#in').click();
      assert.equal(await inside(), true);
      await run(() => {
        board.at = 'b';
        board.probe = board.probed;
      });
      await page.keyboard.press('Escape');
      await wait(100);
      assert.equal(await page.locator('dialog').count(), 0);
      return where();
    },
    way => (kept.includes(way) ? 'b' : null)
  );
for (const what of opens)
  add(
    `${what} over a list that is registered again later, after a change`,
    [plain, lit, litBare],
    { focusable: true },
    async tools => {
      const { focus, run, gone } = tools;
      await openIn(tools, what);
      await focus('b');
      await run(() => {
        void open();
        board.dispose();
      });
      await gone();
      await run(() => {
        board.data.todo.unshift('new');
        board.draw();
        board.register();
      });
      return shut(tools, what);
    },
    way => (kept.includes(way) ? 'b' : null)
  );
for (const what of opens)
  add(
    `${what} closes, and the plugin deletes the item and focuses the next one`,
    bare,
    { focusable: true },
    async tools => {
      const { focus, run } = tools;
      await openIn(tools, what);
      await focus('b');
      await run(() => {
        void open();
        board.list('todo').addEventListener(
          'focus',
          () => {
            if (board.selected) return;
            board.selected = true;
            board.at = 'c';
            board.without('b');
            board.draw();
            board.li('c').focus();
          },
          true
        );
      });
      return shut(tools, what);
    },
    () => 'c'
  );
for (const what of opens)
  add(
    `${what} over a list that is no longer sortable`,
    all,
    { focusable: true },
    async tools => {
      const { focus, run, gone } = tools;
      await openIn(tools, what);
      await focus('b');
      await run(() => {
        void open();
        board.dispose();
      });
      await gone();
      return shut(tools, what);
    },
    () => 'b',
    'no list'
  );
/** Opens it from a button in the item, which gets the focus back. */
const openFrom = async (tools, what) => {
  await tools.run(what => {
    const button =
      what === 'a menu'
        ? ui.controls.menu('More', [{ label: 'One', onClick() {} }])
        : document.createElement('button');
    board.at = 'b';
    board.li('b').append(button);
    button.focus();
    if (what === 'a menu') button.click();
    else ui.notify('Done', { action: { label: 'Undo', run() {} } });
  }, what);
  const inside = tools.page.locator(
    what === 'a menu' ? '.ext-menu button' : '.ext-toast-action'
  );
  await inside.waitFor();
  await inside.focus();
  return async () => {
    await tools.page.keyboard.press(what === 'a menu' ? 'Escape' : 'Enter');
    await tools.wait(100);
    return tools.where();
  };
};
for (const what of ['a menu', 'a message']) {
  add(
    `${what} over a list that is registered again later, after a change`,
    [lit, litBare],
    { inner: true },
    async tools => {
      const close = await openFrom(tools, what);
      await tools.run(() => board.dispose());
      await tools.gone();
      await tools.run(() => {
        board.data.todo.unshift('new');
        board.draw();
        board.register();
      });
      return close();
    },
    way => (kept.includes(way) ? 'b' : null)
  );
  for (const goes of ['away', 'to a field'])
    for (const change of ['a new item', 'the end first', 'no first item'])
      add(
        `${what} closes, and the plugin draws ${change} and takes the focus ${goes}`,
        all,
        { inner: true },
        async tools => {
          const close = await openFrom(tools, what);
          await tools.run(
            ([goes, change]) => {
              board.list('todo').addEventListener(
                'focus',
                () => {
                  if (board.selected) return;
                  board.selected = true;
                  const { todo } = board.data;
                  if (change === 'a new item') todo.unshift('new');
                  else if (change === 'the end first') todo.reverse();
                  else todo.shift();
                  board.draw();
                  if (goes === 'away') document.activeElement.blur();
                  else document.querySelector('#field').focus();
                },
                true
              );
            },
            [goes, change]
          );
          return close();
        },
        () => (goes === 'away' ? null : 'field')
      );
}
add(
  'the user answers a message, and the list changes meanwhile',
  all,
  { focusable: true },
  async ({ focus, run, page, wait, where }) => {
    await focus('b');
    await run(() => {
      ui.notify('Done', { action: { label: 'Undo', run() {} } });
    });
    const undo = page.locator('.ext-toast-action');
    await undo.waitFor();
    await undo.focus();
    await run(() => {
      board.data.todo.unshift('new');
      board.draw();
    });
    await page.keyboard.press('Enter');
    await wait(100);
    return where();
  },
  way => (way === plain ? null : 'b')
);
for (const by of ['Escape', 'Close'])
  for (const part of [undefined, 'input'])
    add(
      `a panel with a list asks before it closes by ${by}, and stays without the item${part ? ' of the field' : ''}`,
      all,
      { focusable: true, inner: true },
      async ({ focus, run, page, wait }) => {
        await run(() => {
          const view = board.list('todo').parentElement;
          const panel = ui.openPanel('List', element => element.append(view));
          panel.onBeforeClose(async () => !(await ui.confirm('Stay?')));
        });
        await wait(150);
        // The field has a name of its own.
        if (part)
          await run(() => (board.li('b').querySelector('input').id = 'own'));
        await focus('b', part);
        if (by === 'Escape') await page.keyboard.press('Escape');
        else
          await page
            .locator('dialog')
            .getByRole('button', { name: 'close' })
            .click();
        await page.locator('.ext-accept').waitFor();
        await run(() => {
          board.at = null;
          board.without('b');
          board.draw();
        });
        await page.keyboard.press('Enter');
        await wait(100);
        return run(() => board.reach());
      },
      () => null,
      'elsewhere'
    );
// A list in a note: a panel that closes gives its focus to the item, not to the
// editor, although the item is drawn again as it gets the focus.
for (const what of opens)
  add(
    `${what} over a list in a note, which is drawn as it gets the focus`,
    all,
    { focusable: true },
    async tools => {
      const { focus, run } = tools;
      await openIn(tools, what);
      await run(() => {
        const host = document.createElement('editor-host');
        host.tabIndex = -1;
        const view = board.list('todo').parentElement;
        view.before(host);
        host.append(view);
      });
      await focus('a');
      await run(() => {
        void open();
        let drawn = false;
        board.on = event => {
          if (event.type !== 'focus' || drawn) return;
          drawn = true;
          board.draw();
        };
      });
      return shut(tools, what);
    },
    () => 'a'
  );

// A redraw between a press and the focus that it brings.
for (const event of ['pointerdown', 'mousedown', 'mouseup', 'click'])
  for (const shadow of [undefined, 'open'])
    add(
      `the pressed item goes to the top on ${event}${shadow ? ' in a shadow root' : ''}`,
      all,
      { shadow },
      async ({ focus, click, run, where }) => {
        await run(event => {
          board.list('todo').addEventListener(event, ({ target }) => {
            const { sortId } = target.closest('li').dataset;
            board.data.todo = [
              sortId,
              ...board.data.todo.filter(id => id !== sortId),
            ];
            board.draw();
          });
        }, event);
        await focus('a');
        await click('c');
        return where();
      },
      // Its element is gone before the browser can focus that.
      way => (way === plain && /down/.test(event) ? ['c', null] : 'c')
    );
add(
  'a press that scrolls is no press on the item',
  bare,
  { focusable: true },
  async ({ at, run, where }) => {
    await run(() => {
      const press = type =>
        board
          .li('c')
          .dispatchEvent(
            new PointerEvent(type, { bubbles: true, composed: true })
          );
      press('pointerdown');
      press('pointercancel');
      board.data.todo.unshift('new');
      board.draw();
    });
    await at('b');
    await run(() => board.li('b').focus());
    return where();
  },
  () => 'b'
);

// A field or button in an item: its element cannot be told from another one.
add(
  'the focus is on a button in the item, and an item is added',
  all,
  { inner: true },
  async ({ focus, keys, run, where }) => {
    await focus('a', '.act');
    await run(() => {
      board.data.todo.unshift('new');
      board.draw();
    });
    const at = await where();
    await keys('Enter');
    assert.deepEqual(await run(() => board.pressed), at ? ['a'] : []);
    return at;
  },
  way => (kept.includes(way) ? 'a' : null)
);
add(
  'the user types in a field of the item, and an item is added',
  all,
  { inner: true },
  async ({ focus, run, page, where }) => {
    await focus('a', 'input');
    await page.keyboard.type('12');
    await run(() => {
      board.data.todo.unshift('new');
      board.draw();
    });
    const at = await where();
    await page.keyboard.type('34');
    assert.deepEqual(await run(() => board.texts), { a: at ? '1234' : '12' });
    return at;
  },
  way => (kept.includes(way) ? 'a' : null)
);

// What ends the wait for a moved item that is drawn in two steps.
for (const [does, expected] of Object.entries({
  nothing: 'a',
  'presses a key on it': 'a',
  'presses a key when it is gone': null,
  'clicks the page when it is gone': null,
  'goes to its field': null,
  'goes to its field, and back': 'a',
  'clicks a tool that keeps the focus': 'a',
  'moves another item, too': 'b',
}))
  add(
    `a move in two steps, the user ${does}`,
    [plain, litBare, reactBare],
    { inner: true, grip: true },
    async ({
      at,
      move,
      focus,
      click,
      clickPage,
      keys,
      run,
      wait,
      page,
      where,
    }) => {
      await run(() => {
        const tool = document.createElement('span');
        tool.id = 'tool';
        tool.textContent = 'Tool';
        tool.onmousedown = event => event.preventDefault();
        document.body.prepend(tool);
        board.onMove = async (id, to) => {
          board.done = () => {
            board.put(id, to);
            board.draw();
          };
        };
      });
      // The second step is in time, however slow the machine is.
      await page.clock.setFixedTime(Date.now());
      await move('ArrowRight', '.grip');
      if (does.endsWith('on it')) await keys('Shift', 'x');
      if (does.includes('field')) await click('a', 'input');
      if (does.endsWith('back')) await click('a', '.grip');
      if (does.includes('tool')) await page.locator('#tool').click();
      if (does.includes('another')) {
        await focus('b', '.grip');
        await keys(' ', 'ArrowDown', ' ');
        // The first move is over long before the second one.
        await wait(50);
      }
      await run(() => {
        const id = board.moves.at(-1)[0];
        board.data.todo = board.data.todo.filter(other => other !== id);
        board.draw();
      });
      await wait(30);
      if (does.startsWith('presses a key when')) await keys('x');
      if (does.startsWith('clicks the page')) await clickPage();
      if (expected) await at(expected);
      await run(() => board.done());
      return where();
    },
    () => expected
  );
for (const [name, settles, after, expected] of [
  ['1.8 seconds after onMove is done', true, 1800, 'a'],
  ['2.2 seconds after onMove is done', true, 2200, null],
  ['50 seconds after a move that never ends', false, 50_000, 'a'],
  ['70 seconds after a move that never ends', false, 70_000, null],
])
  add(
    `an item that is drawn ${name}`,
    all,
    {},
    async ({ move, run, page }) => {
      await run(settles => {
        board.onMove = async (id, to) => {
          board.without(id);
          board.draw();
          board.done = () => {
            board.put(id, to);
            board.draw();
          };
          if (!settles) await new Promise(() => {});
        };
      }, settles);
      await move();
      await page.clock.runFor(after);
      await run(() => board.done());
      await page.clock.runFor(100);
      return page.evaluate(() => board.where());
    },
    () => expected
  );
add(
  'leaving a lifted item puts it down',
  all,
  {},
  async ({ focus, keys, soon, clickPage, run }) => {
    await focus('a');
    await keys(' ', 'ArrowDown');
    await soon(null);
    await clickPage();
    await keys('Enter', ' ');
    return run(
      () =>
        document.querySelector('[data-ext-drop]')?.textContent ??
        board.moves[0] ??
        null
    );
  },
  () => null
);
async function dragged({ focus, at, run, page, where }, first) {
  await focus('c', first ? '.grip' : 'input');
  const box = async id => {
    const grip = await page.evaluateHandle(
      id => board.li(id).querySelector('.grip'),
      id
    );
    return grip.boundingBox();
  };
  const [from, to] = [await box('a'), await box('d')];
  await page.mouse.move(from.x + 3, from.y + 3);
  await at('a');
  await page.mouse.down();
  await page.mouse.move(to.x + 3, to.y - 8, { steps: 4 });
  await page.mouse.up();
  assert.equal(await run(() => board.moves.length), 1);
  return where();
}
add(
  'an item is dragged while the focus is in a field of another one',
  all,
  { inner: true, grip: true },
  dragged,
  () => 'a'
);
add(
  'an item is dragged, and the plugin takes the press',
  all,
  { inner: true, grip: true },
  async hands => {
    await hands.run(() =>
      board
        .list('todo')
        .addEventListener('mousedown', event => event.preventDefault())
    );
    return dragged(hands, 'c');
  },
  () => 'a'
);
for (const mode of ['open', 'closed'])
  add(
    `a move in a shadow root that is ${mode}`,
    all,
    { shadow: mode },
    async ({ move, where }) => {
      await move();
      return where();
    },
    () => 'a'
  );

// The page scrolls once, to where the moved item has arrived.
const tall = Array.from({ length: 60 }, (_, index) => `i${index}`);
for (const settles of [true, false])
  add(
    `the page scrolls to a moved item once${settles ? '' : ', though the move never ends'}`,
    all,
    { lists: { todo: ['a', ...tall], done: ['x'] } },
    async ({ focus, keys, run, wait, scroll, where, page }) => {
      await run(settles => {
        // The user is back at the top when the item arrives.
        board.onMove = async (id, to, change) => {
          await sleep(100);
          const top = new Promise(resolve =>
            document.addEventListener('scroll', resolve, { once: true })
          );
          scrollTo(0, 0);
          await top;
          board.left = scrollY;
          change();
          if (!settles) await new Promise(() => {});
        };
      }, settles);
      await focus('a');
      await keys(' ', 'ArrowRight', ' ');
      const seen = page.waitForFunction(() => {
        const box = board.li('a', 'done')?.getBoundingClientRect();
        return box && box.top >= 0 && box.bottom <= innerHeight;
      });
      await seen.catch(() => assert.fail('the moved item is out of sight'));
      assert.equal(await run(() => board.left), 0);
      await scroll(-5000);
      await run(() => board.draw());
      await wait(50);
      assert.equal(await run(() => scrollY), 0);
      return where();
    },
    () => 'a'
  );
for (const settles of [true, false])
  add(
    `the page stays while a refused move is drawn again and again${settles ? '' : ', and never ends'}`,
    all,
    { lists: { todo: ['a', 'b', ...tall], done: ['x'] } },
    async ({ move, run, wait, scroll, where }) => {
      await run(settles => {
        board.onMove = () => settles || new Promise(() => {});
        setInterval(() => board.draw(), 50);
      }, settles);
      await move();
      const before = await scroll(1000);
      await wait(300);
      assert.equal(await run(() => scrollY), before);
      return where();
    },
    () => 'a'
  );

add(
  'nothing is left on the elements and the page',
  [plain, litBare],
  {},
  async ({ focus, move, clickPage, run, page }) => {
    await run(() => {
      board.onMove = () => new Promise(() => {});
      board.li('b').blur = function () {
        board.own = true;
        HTMLElement.prototype.blur.call(this);
      };
    });
    for (let left = 5; left; left--) await move();
    assert.equal(await run(() => Object.hasOwn(board.li('a'), 'blur')), true);
    // A method of the plugin's own stays as it is.
    await focus('b');
    await run(() => {
      board.at = null;
      board.li('b').blur();
    });
    await clickPage();
    assert(await run(() => board.own && Object.hasOwn(board.li('b'), 'blur')));
    assert.equal(await run(() => Object.hasOwn(board.li('a'), 'blur')), false);
    await run(() => board.dispose());
    await page.waitForFunction(() => !live.size).catch(() => {});
    return run(() => (live.size ? [...live].join() : null));
  },
  () => null,
  'no list'
);

const total = cases.length;
const failures = [];
const started = Date.now();
const browsers = await Promise.all(
  Array.from({ length: Math.ceil(size / 8) }, () =>
    (isWebKit ? webkit : chromium).launch()
  )
);
async function runCase({ title, way, options, run, expected, last }, browser) {
  const context = await browser.newContext({
    viewport: { width: 1000, height: 700 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(isWebKit ? 20_000 : 8000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    const timed = title.includes('seconds after');
    if (timed) await page.clock.install({ time: 0 });
    await page.route('**/*', route =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><style>li { padding: 10px; width: 200px }</style><body></body>',
      })
    );
    await page.goto('http://localhost/');
    // From here only the case itself lets time pass.
    if (timed) await page.clock.pauseAt(3_600_000);
    await page.evaluate(() => {
      // Listeners on the window that a signal ends, and repeated timers.
      window.live = new Set();
      const add = window.addEventListener;
      window.addEventListener = function (type, listener, options) {
        const { signal } = options ?? {};
        if (signal) {
          const entry = `listener ${type} ${live.size}`;
          live.add(entry);
          signal.addEventListener('abort', () => live.delete(entry));
        }
        return add.call(this, type, listener, options);
      };
      const { setInterval: set, clearInterval: clear } = window;
      window.setInterval = (...rest) => {
        const id = set(...rest);
        live.add(id);
        return id;
      };
      window.clearInterval = id => {
        live.delete(id);
        clear(id);
      };
    });
    for (const content of [script, outputFiles[0].text])
      await page.addScriptTag({ content });
    await page.evaluate(setUp, { ...options, way });
    const focus = await run(hands(page));
    const wrong = await page.evaluate(() => board.wrong);
    assert.deepEqual(wrong, [], 'an item that the user is not on gets a key');
    const right = [expected(way)].flat();
    assert(
      right.includes(focus),
      `the focus is on ${focus}, not on ${right.join(' or ')}`
    );
    // The host still knows where the user is when something else changes.
    if (!last && !timed) {
      await page.evaluate(() => {
        board.data.todo = ['late', ...board.data.todo];
        board.draw();
      });
      await page.waitForTimeout(30);
      const [again, wrong] = await page.evaluate(() => [
        board.where(),
        board.wrong,
      ]);
      assert.deepEqual(wrong, [], 'a later redraw gives a key to another item');
      assert(
        again === focus || (options.inner && again === null),
        `after a later redraw the focus is on ${again}, not on ${focus}`
      );
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    failures.push(title);
    console.error('not ok', title, String(error).slice(0, 400), errors);
  } finally {
    await context.close();
  }
}
await Promise.all(
  Array.from({ length: size }, async (_, index) => {
    for (let next = cases.shift(); next; next = cases.shift())
      await runCase(next, browsers[index % browsers.length]);
  })
);
await Promise.all(browsers.map(browser => browser.close()));
console.log(
  `${failures.length ? 'not ok' : 'ok'} focus: ${total - failures.length} of ${total} in ${Math.round((Date.now() - started) / 1000)} s`
);
process.exitCode = failures.length ? 1 : 0;
