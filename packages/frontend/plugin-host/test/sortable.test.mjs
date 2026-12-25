import assert from 'node:assert/strict';
import { test } from 'node:test';

import { uiFixture } from './ui-fixture.mjs';
import { until } from './until.mjs';

/**
 * Lists end some things with a short timer that starts another one. Timers run
 * in the order in which they are due, so this comes after them at any speed.
 */
const tick = async () => {
  for (let step = 0; step < 4; step++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

/** Two columns of a board that the plugin draws again after each move. */
async function board(t, options = {}) {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { window, document, ui } = fixture;
  const data = { todo: ['a', 'b', 'c'], done: ['d'] };
  const moves = [];
  const lists = {};
  const draw = () => {
    for (const [name, ids] of Object.entries(data)) {
      lists[name].replaceChildren(
        ...ids.map(id => {
          const item = document.createElement('li');
          item.dataset.sortId = id;
          item.textContent = `Card ${id}`;
          return item;
        })
      );
    }
  };
  const onMove = (id, to) => {
    moves.push([id, to]);
    for (const ids of Object.values(data)) {
      const index = ids.indexOf(id);
      if (index >= 0) {
        ids.splice(index, 1);
      }
    }
    const ids = data[to.container];
    ids.splice(to.before ? ids.indexOf(to.before) : ids.length, 0, id);
    draw();
  };
  const handles = {};
  for (const name of Object.keys(data)) {
    const list = document.createElement('ul');
    list.id = name;
    list.setAttribute('aria-label', name.toUpperCase());
    lists[name] = list;
    document.body.append(list);
  }
  draw();
  for (const [name, list] of Object.entries(lists)) {
    handles[name] = ui.sortable(list, {
      items: 'li',
      group: 'board',
      onMove,
      ...options,
    });
  }
  const item = id => document.querySelector(`[data-sort-id="${id}"]`);
  const key = (key, target = document.activeElement) => {
    const event = new window.KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    return event;
  };
  const said = () =>
    document.querySelector('[role="status"]')?.textContent ?? '';
  return { ...fixture, data, moves, lists, handles, item, key, said, draw };
}

test('items are moved with the keyboard, within a list and between lists', async t => {
  const { document, data, moves, lists, item, key, said } = await board(t);
  const a = item('a');
  assert.equal(a.getAttribute('tabindex'), '0');
  assert.equal(a.getAttribute('aria-roledescription'), 'sortable');
  a.focus();
  const help = document.getElementById(a.getAttribute('aria-describedby'));
  assert.match(help.textContent, /Space to pick it up/);

  // The editor around the list sees none of the keys that move an item.
  const outside = [];
  document.body.addEventListener('keydown', event => outside.push(event.key));
  assert(key(' ').defaultPrevented);
  assert.equal(said(), 'Card a picked up, item 1 of 3.');
  key('ArrowDown');
  assert.equal(said(), 'Card a at position 2 of 3.');
  assert.equal(item('c').dataset.extDrop, 'before');
  // Nothing has moved yet.
  assert.deepEqual(moves, []);
  key(' ');
  assert.deepEqual(moves, [['a', { container: 'todo', before: 'c' }]]);
  assert.equal(said(), 'Card a dropped.');
  await tick();
  assert(document.activeElement === item('a'));
  assert.deepEqual(data.todo, ['b', 'a', 'c']);
  assert.deepEqual(outside, []);

  key(' ');
  key('ArrowRight');
  assert.equal(said(), 'Card a at position 2 of 2 in DONE.');
  assert.equal(item('d').dataset.extDrop, 'after');
  key('ArrowUp');
  key('Enter');
  await tick();
  assert.deepEqual(data.done, ['a', 'd']);
  assert(document.activeElement === item('a'));
  assert.equal(document.querySelector('[data-ext-drop]'), null);

  // Back again, right to left.
  lists.done.style.direction = 'rtl';
  lists.todo.style.direction = 'rtl';
  key(' ');
  // The list to the left of a right to left board is the next one.
  key('ArrowRight');
  key(' ');
  await tick();
  assert.deepEqual(data.todo, ['a', 'b', 'c']);
});

test('Escape and leaving cancel a move, and a removed item ends it', async t => {
  const { window, document, data, moves, lists, item, key, said, draw } =
    await board(t);
  item('b').focus();
  key(' ');
  key('ArrowDown');
  const escape = key('Escape');
  assert(escape.defaultPrevented);
  assert.equal(said(), 'Moving Card b cancelled.');
  assert.equal(document.querySelector('[data-ext-drop]'), null);
  // With nothing picked up, Escape is not the list's.
  assert(!key('Escape').defaultPrevented);

  key(' ');
  assert(!key('Tab').defaultPrevented);
  assert.equal(said(), 'Moving Card b cancelled.');

  // Where it would go survives a redraw by someone else, such as a peer.
  key(' ');
  key('ArrowUp');
  data.todo.push('e');
  draw();
  await tick();
  assert(document.activeElement === item('b'));
  assert.equal(item('a').dataset.extDrop, 'before');

  data.todo.splice(data.todo.indexOf('b'), 1);
  draw();
  await tick();
  assert.equal(said(), 'Moving Card b cancelled.');
  assert.deepEqual(moves, []);
  assert.equal(document.querySelector('[data-ext-drop]'), null);

  // Keys in a field or button of an item are theirs.
  const button = document.createElement('button');
  item('a').append(button);
  assert(!key(' ', button).defaultPrevented);
  // A copy of an event that a list does not own.
  const other = new window.KeyboardEvent('keydown', {
    key: ' ',
    bubbles: true,
    cancelable: true,
  });
  lists.todo.dispatchEvent(other);
  assert(!other.defaultPrevented);
});

test('a handle, a name and disposal', async t => {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { window, document, ui, lifetime } = fixture;
  const list = document.createElement('div');
  list.innerHTML =
    '<div class="card" id="x"><span class="grip" aria-describedby="mine">≡</span> Text</div>';
  document.body.append(list);
  const options = {
    items: '.card',
    handle: '.grip',
    label: () => 'Named',
    onMove() {},
  };
  const handle = ui.sortable(list, options);
  assert.throws(() => ui.sortable(list, options), { code: 'invalid' });
  assert.throws(() => ui.sortable(list, { items: '.card' }), {
    code: 'invalid',
  });
  assert.throws(
    () =>
      ui.sortable(document.createElement('div'), { ...options, items: '!' }),
    { code: 'invalid' }
  );
  assert.throws(
    () =>
      ui.sortable(document.createElement('div'), { ...options, group: 'g' }),
    { code: 'invalid' }
  );
  const grip = list.querySelector('.grip');
  assert.equal(grip.getAttribute('tabindex'), '0');
  assert.equal(grip.getAttribute('role'), 'group');
  grip.focus();
  assert.match(grip.getAttribute('aria-describedby'), /^mine sort-help-/);
  grip.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: ' ', bubbles: true })
  );
  assert.match(
    document.querySelector('[role="status"]').textContent,
    /^Named picked up/
  );

  handle.dispose();
  // For a moment the plugin may register the list again.
  assert(grip.hasAttribute('tabindex'));
  await new Promise(resolve => setTimeout(resolve, 100));
  for (const name of [
    'tabindex',
    'role',
    'aria-roledescription',
    'data-ext-sort',
  ]) {
    assert(!grip.hasAttribute(name), name);
  }
  assert.equal(grip.getAttribute('aria-describedby'), 'mine');
  assert.equal(document.querySelector('[role="status"]'), null);
  assert.equal(document.querySelector('[data-ext-drop]'), null);
  const after = new window.KeyboardEvent('keydown', {
    key: ' ',
    bubbles: true,
    cancelable: true,
  });
  grip.dispatchEvent(after);
  assert(!after.defaultPrevented);

  ui.sortable(list, options);
  lifetime.dispose();
  assert.equal(grip.dataset.extSort, undefined);
  assert.throws(() => ui.sortable(list, options), { code: 'disposed' });
});

test('a list of ten thousand rows has elements for a few', async t => {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { window, document, ui, lifetime } = fixture;
  const rendered = [];
  const released = [];
  let version = 1;
  const list = ui.controls.virtualList({
    label: 'Rows',
    count: 10_000,
    estimateSize: 40,
    render: index => {
      rendered.push(index);
      const row = document.createElement('button');
      row.textContent = `Row ${index} v${version}`;
      return row;
    },
    release: (_, index) => released.push(index),
  });
  document.body.append(list);
  const items = () => [...list.querySelectorAll('[role=listitem]')];
  const shown = () =>
    items().map(item => Number(item.getAttribute('aria-posinset')) - 1);
  assert(items().length < 30, `${items().length} rows`);
  assert.equal(items()[0].getAttribute('aria-setsize'), '10000');
  assert.equal(
    list.querySelector('[role=list]').getAttribute('aria-label'),
    'Rows'
  );
  assert.equal(list.querySelector('[role=list]').style.height, '400000px');

  list.querySelector('button').focus();
  list.scrollTop = 200_000;
  list.dispatchEvent(new window.Event('scroll'));
  // The row with focus stays, and the rows stay in the order of the list.
  assert.equal(shown()[0], 0);
  assert(shown().includes(5000));
  assert.deepEqual(
    shown(),
    shown().toSorted((a, b) => a - b)
  );
  assert(items().length < 30);
  assert(released.length > 10);

  // Rows are drawn anew in a task of their own, and the one with the focus once
  // the user has left it.
  version = 2;
  list.update();
  await tick();
  const texts = () => items().map(item => item.textContent);
  assert.equal(document.activeElement.textContent, 'Row 0 v1');
  assert(
    texts()
      .slice(1)
      .every(text => text.endsWith('v2'))
  );
  list.scrollToIndex(9999);
  await tick();
  assert(shown().includes(9999));
  list.update(3);
  await tick();
  assert.deepEqual(shown(), [0, 1, 2]);
  assert.equal(items()[0].getAttribute('aria-setsize'), '3');
  document.activeElement.blur();
  await tick();
  assert.deepEqual(texts(), ['Row 0 v2', 'Row 1 v2', 'Row 2 v2']);
  list.update(0);
  await tick();
  assert.deepEqual(shown(), []);
  list.update(2);
  await tick();

  const before = released.length;
  list.dispose();
  assert.equal(released.length, before + 2);
  list.update(5);
  assert.deepEqual(shown(), []);
  assert.throws(
    () => ui.controls.virtualList({ count: -1, estimateSize: 1, render() {} }),
    { code: 'invalid' }
  );
  lifetime.dispose();
});

test('a row in use is not replaced, and is drawn once it is left', async t => {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { window, document, ui, lifetime } = fixture;
  const advice = [];
  lifetime.advise = message => advice.push(message);
  let version = 1;
  const list = ui.controls.virtualList({
    count: 3,
    estimateSize: 40,
    render: index => {
      const row = document.createElement('div');
      for (const name of ['input', 'button']) {
        const control = document.createElement(name);
        control.textContent = control.title = `${index} v${version}`;
        row.append(control);
      }
      return row;
    },
  });
  document.body.append(list);
  const titles = () =>
    [...list.querySelectorAll('button')].map(button => button.title);
  const update = async () => {
    version++;
    list.update();
    // Never before it returns.
    assert(titles().every(title => !title.endsWith(`v${version}`)));
    await tick();
  };
  await update();
  assert.deepEqual(titles(), ['0 v2', '1 v2', '2 v2']);
  assert.deepEqual(advice, []);

  for (const name of ['input', 'button']) {
    const control = list.querySelectorAll(name)[1];
    const before = control.title;
    control.focus();
    await update();
    assert(document.activeElement === control, `the ${name} was replaced`);
    assert.deepEqual(titles(), [`0 v${version}`, before, `2 v${version}`]);
    assert(advice.at(-1).includes('refresh'));
    control.blur();
    await tick();
    assert.equal(titles()[1], `1 v${version}`);
  }

  // One that is pressed, also without the focus, until a double click is over.
  const button = list.querySelectorAll('button')[2];
  const send = (target, type) =>
    target.dispatchEvent(new window.Event(type, { bubbles: true }));
  send(button, 'pointerdown');
  await update();
  send(window, 'pointerup');
  await tick();
  assert(button.isConnected, 'the pressed button was replaced');
  await new Promise(done => setTimeout(done, 600));
  assert.equal(titles()[2], `2 v${version}`);
  lifetime.dispose();
});

test('rows are changed in place, and keep their elements, with refresh', async t => {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { document, ui, lifetime } = fixture;
  let items = ['a', 'b', 'c'];
  let version = 1;
  const log = [];
  const list = ui.controls.virtualList({
    count: 3,
    estimateSize: 40,
    key: index => items[index],
    render: index => {
      log.push(`render ${items[index]}`);
      const row = document.createElement('div');
      row.append(
        document.createElement('input'),
        document.createElement('output')
      );
      return row;
    },
    refresh: (row, index) => {
      log.push(`refresh ${items[index]}`);
      row.querySelector('output').textContent = `${items[index]} ${version}`;
    },
    release: (_, index) => log.push(`release ${index}`),
  });
  document.body.append(list);
  const take = () => log.splice(0);
  assert.deepEqual(take(), ['render a', 'render b', 'render c']);
  const field = list.querySelectorAll('input')[1];
  field.focus();
  version = 2;
  list.update();
  assert.deepEqual(take(), ['refresh a', 'refresh b', 'refresh c']);

  // The row with the focus goes with its item. The others are at their index.
  items = ['new', 'a', 'b', 'c'];
  list.update(4);
  assert(document.activeElement === field, 'the field was replaced');
  await tick();
  const row = field.closest('[role=listitem]');
  assert.deepEqual(
    [row.getAttribute('aria-posinset'), row.getAttribute('aria-setsize')],
    ['3', '4']
  );
  assert([...list.querySelectorAll('[role=listitem]')].indexOf(row) === 2);
  assert.deepEqual(take(), [
    'refresh a',
    'refresh b',
    'refresh c',
    'render new',
  ]);

  // Its item is in a new place, and all others are too.
  items = ['c', 'b', 'a', 'new'];
  version = 3;
  list.update();
  assert.deepEqual(take().toSorted(), [
    'refresh a',
    'refresh b',
    'refresh c',
    'refresh new',
  ]);
  await tick();
  assert(document.activeElement === field, 'the field was replaced');
  assert.deepEqual(
    [...list.querySelectorAll('output')].map(output => output.textContent),
    ['c 3', 'b 3', 'a 3', 'new 3']
  );
  items = ['new', 'a', 'b', 'c'];
  list.update();
  await tick();

  // Without its item it goes, and the row at its place has the focus.
  items = ['new', 'a', 'c'];
  list.update(3);
  await until(() => !field.isConnected);
  assert.equal(
    document.activeElement.getAttribute('aria-posinset'),
    '3',
    document.activeElement.className
  );
  list.update(0);
  await tick();
  assert(document.activeElement === list, 'the list has the focus');
  for (const wrong of [{ key: 'id' }, { refresh: true }]) {
    assert.throws(
      () =>
        ui.controls.virtualList({
          count: 0,
          estimateSize: 1,
          render() {},
          ...wrong,
        }),
      { code: 'invalid' }
    );
  }
  lifetime.dispose();
});

test('refresh can end an edit, and can lead to another update', async t => {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { document, ui, lifetime } = fixture;
  let editing = true;
  let total = 0;
  let calls = 0;
  const released = [];
  const list = ui.controls.virtualList({
    count: 2,
    estimateSize: 40,
    key: index => `k${index}`,
    render: () => {
      const row = document.createElement('div');
      row.append(
        document.createElement('input'),
        document.createElement('output')
      );
      return row;
    },
    refresh: (row, index) => {
      calls++;
      if (!editing) {
        row.querySelector('input')?.remove();
      }
      // As the `blur` of a field does that saves.
      if (index === 0 && total < 3) {
        total++;
        list.update();
      }
      row.querySelector('output').textContent = total;
    },
    release: (_, index) => released.push(index),
  });
  document.body.append(list);
  const totals = () =>
    [...list.querySelectorAll('output')].map(output => output.textContent);
  list.querySelector('input').focus();
  editing = false;
  list.update();
  assert.equal(list.querySelectorAll('input').length, 0);
  assert.equal(document.activeElement.getAttribute('aria-posinset'), '1');
  for (let i = 0; i < 4; i++) {
    await tick();
  }
  assert.deepEqual(totals(), ['3', '3']);
  assert(calls <= 8, `${calls} calls`);
  assert.deepEqual(released, []);
  lifetime.dispose();
  assert.deepEqual(released, [0, 1]);
});

test('a move does not take the focus from where the user has gone', async t => {
  const { document, data, lists, item, key, draw } = await board(t);
  item('a').focus();
  key(' ');
  key('ArrowDown');
  key(' ');
  await tick();
  assert(document.activeElement === item('a'), 'the moved card lost the focus');
  // The plugin draws once more, for example after it has saved.
  draw();
  await tick();
  assert(document.activeElement === item('a'), 'the moved card lost the focus');
  // The user goes to a field in the list, and the plugin draws a row.
  const field = document.createElement('input');
  lists.todo.append(field);
  field.focus();
  lists.todo.append(
    Object.assign(document.createElement('li'), { textContent: 'New' })
  );
  await tick();
  assert(document.activeElement === field, 'the field lost the focus');
  // Nor to another card, or after the field is left.
  draw();
  lists.todo.append(field);
  field.focus();
  item('c').focus();
  data.todo.push('e');
  draw();
  await tick();
  assert(
    document.activeElement !== item('a'),
    'the focus went back to the card'
  );
});

test('the focus follows a card whose element the plugin reuses', async t => {
  const { window, document, ui } = await board(t);
  const list = document.createElement('ul');
  document.body.append(list);
  const ids = ['x', 'y'];
  // Drawn without keys: the elements stay and get other cards.
  const draw = () =>
    ids.forEach((id, index) => {
      const item = list.children[index] ?? document.createElement('li');
      if (!item.isConnected) {
        list.append(item);
      }
      item.dataset.sortId = id;
      item.textContent = id;
    });
  draw();
  ui.sortable(list, {
    items: 'li',
    onMove() {
      ids.reverse();
      draw();
    },
  });
  const [first, second] = list.children;
  first.focus();
  for (const key of [' ', 'ArrowDown', ' ']) {
    first.dispatchEvent(
      new window.KeyboardEvent('keydown', { key, bubbles: true })
    );
  }
  await tick();
  assert(document.activeElement === second, 'the focus stayed on another card');
});

test('an item of a tree cannot be moved into itself', async t => {
  const { window, document, ui } = await board(t);
  const moves = [];
  const list = (id, parent) => {
    const list = document.createElement('ul');
    parent.append(list);
    list.id = id;
    return list;
  };
  const node = (id, parent) => {
    const item = document.createElement('li');
    parent.append(item);
    item.dataset.sortId = id;
    return item;
  };
  const tree = list('tree', document.body);
  const x = node('x', tree);
  const children = list('x-children', x);
  node('y', children);
  node('z', tree);
  for (const container of [tree, children]) {
    ui.sortable(container, {
      items: 'li',
      group: 'tree',
      onMove: (id, to) => moves.push([id, to]),
    });
  }
  x.focus();
  // Right goes to the next list, here only the one inside the item. A further
  // Left would come back, and hide that it was entered.
  for (const key of [' ', 'ArrowRight', ' ']) {
    x.dispatchEvent(
      new window.KeyboardEvent('keydown', { key, bubbles: true })
    );
  }
  assert.deepEqual(moves, []);
});
