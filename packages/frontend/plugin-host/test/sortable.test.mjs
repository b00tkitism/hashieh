import assert from 'node:assert/strict';
import { test } from 'node:test';

import { uiFixture } from './ui-fixture.mjs';

const tick = () => new Promise(resolve => setTimeout(resolve, 10));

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
  assert.equal(document.activeElement, item('a'));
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
  assert.equal(document.activeElement, item('a'));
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
  assert.equal(document.activeElement, item('b'));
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

  version = 2;
  list.update();
  assert.equal(document.activeElement.textContent, 'Row 0 v2');
  list.scrollToIndex(9999);
  assert(shown().includes(9999));
  list.update(3);
  assert.deepEqual(shown(), [0, 1, 2]);
  assert.equal(items()[0].getAttribute('aria-setsize'), '3');
  list.update(0);
  assert.deepEqual(shown(), []);
  list.update(2);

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

test('drawing the rows again keeps the focused control and its caret', async t => {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { document, ui, lifetime } = fixture;
  const data = [
    { name: '', note: '' },
    { name: '', note: '' },
  ];
  let warned = false;
  let locked = false;
  const field = (index, key) => {
    const input = document.createElement('input');
    // As the fields of ctx.ui.controls do, a new ID each time.
    input.id = `${key}-${Math.random()}`;
    input.dataset.k = key;
    input.value = data[index][key];
    return input;
  };
  const button = (text, key = text) => {
    const element = document.createElement('button');
    element.textContent = text;
    element.dataset.k = key;
    // They move within the row.
    element.name = key;
    return element;
  };
  const list = ui.controls.virtualList({
    count: data.length,
    estimateSize: 40,
    render: index => {
      const row = document.createElement('div');
      const star = button(data[index].star ? 'Unstar' : 'Star', 'star');
      star.disabled = locked;
      row.append(
        field(index, 'name'),
        field(index, 'note'),
        ...(warned ? [button('Warning')] : []),
        button('Delete'),
        star
      );
      return row;
    },
  });
  document.body.append(list);
  const row = index => list.querySelectorAll('[role=listitem]')[index];
  const control = (index, key) => row(index).querySelector(`[data-k=${key}]`);
  const focus = () => document.activeElement.dataset.k;

  // The second field, with the caret in the middle of its text.
  data[1].note = 'hello';
  list.update();
  control(1, 'note').focus();
  control(1, 'note').setSelectionRange(1, 3, 'backward');
  list.update();
  assert(document.activeElement === control(1, 'note'), `focus: ${focus()}`);
  const { selectionStart, selectionEnd, selectionDirection } =
    document.activeElement;
  assert.deepEqual(
    [selectionStart, selectionEnd, selectionDirection],
    [1, 3, 'backward']
  );

  // A button whose text changes stays where it was.
  control(1, 'star').focus();
  data[1].star = true;
  list.update();
  assert(document.activeElement === control(1, 'star'), `focus: ${focus()}`);
  // One that appears before it does not take its place.
  warned = true;
  list.update();
  assert(document.activeElement === control(1, 'star'), `focus: ${focus()}`);
  control(1, 'Delete').focus();
  warned = false;
  list.update();
  assert.equal(focus(), 'Delete');

  // Without its control the row has the focus, not another control.
  control(1, 'star').focus();
  locked = true;
  list.update();
  assert(document.activeElement === row(1), `focus: ${focus()}`);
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
  const row = field.closest('[role=listitem]');
  assert.deepEqual(
    [row.getAttribute('aria-posinset'), row.getAttribute('aria-setsize')],
    ['3', '4']
  );
  assert([...list.querySelectorAll('[role=listitem]')].indexOf(row) === 2);
  assert(take().includes('refresh b'));

  // Without its item it goes, and the row at its place has the focus.
  items = ['new', 'a', 'c'];
  list.update(3);
  assert(!field.isConnected);
  assert.equal(
    document.activeElement.getAttribute('aria-posinset'),
    '3',
    document.activeElement.className
  );
  list.update(0);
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

test('a button that takes the label of its neighbour keeps the focus', async t => {
  const fixture = await uiFixture();
  t.after(fixture.dispose);
  const { document, ui, lifetime } = fixture;
  let on = [false, false];
  let extra = [];
  let named = false;
  const list = ui.controls.virtualList({
    count: 1,
    estimateSize: 40,
    render: () => {
      const row = document.createElement('div');
      for (const label of [...on.map(set => (set ? 'On' : 'Off')), ...extra]) {
        const element = document.createElement('button');
        element.textContent = label;
        element.name = named ? `choice-${row.childElementCount}` : '';
        row.append(element);
      }
      return row;
    },
  });
  document.body.append(list);
  const buttons = () => [...list.querySelectorAll('button')];
  const press = (place, next, more = []) => {
    buttons()[place].focus();
    on = next;
    extra = more;
    list.update();
    assert.equal(buttons().indexOf(document.activeElement), place);
  };

  press(0, [true, false]);
  press(0, [false, false]);
  // The two swap, as one choice of two does.
  on = [false, true];
  list.update();
  press(0, [true, false]);
  // Also where a button appears with it.
  on = [false, false];
  extra = [];
  list.update();
  named = true;
  list.update();
  press(0, [true, false], ['Clear']);
  // Without names nothing says which of them it is now, so it is none.
  named = false;
  extra = [];
  list.update();
  buttons()[0].focus();
  extra = ['Clear'];
  list.update();
  assert.equal(document.activeElement.className, 'ext-virtual-row');
  lifetime.dispose();
});

test('a move does not take the focus from where the user has gone', async t => {
  const { document, data, lists, item, key, draw } = await board(t);
  item('a').focus();
  key(' ');
  key('ArrowDown');
  key(' ');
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
