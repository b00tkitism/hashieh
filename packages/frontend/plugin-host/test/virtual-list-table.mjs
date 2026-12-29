// ctx.ui.controls.virtualList: every combination of where the focus is, how a
// row is drawn, what changes, who calls update() and what the user does next,
// against the rule of src/virtual-list.ts:
//
//   A row in use, which has the focus or is pressed, keeps its element and goes
//   where its item goes. With `refresh` it is changed in place, and without it
//   it stays as it is until the user has left it. Where the item is gone, the
//   row at that place has the focus. Once left, every row shows its item.
//
// What must happen comes from a model of the list, and what a field makes of the
// keys from the same keys in a list that is never drawn again.
//
// A second table has what a press leads to: the submit of a form, a double click,
// the change of a box or a choice, and a field that saves as it is left.
//
// Usage: node test/virtual-list-table.mjs [--webkit] [--full] [--case=<name>]
// Without --full it runs a sample with every three values together.
//
// Left out, as they cannot happen: a listener of nothing; `change` of editable
// text and of buttons; leaving a checkbox, a list or a date with a change, which
// they report before. Also Tab with nothing focused, where the engines choose
// the start, and what undo does after its field was left, which is up to them.
import assert from 'node:assert/strict';

import { chromium, webkit } from 'playwright';

import { script } from './ui-bundle.mjs';

const option = name =>
  process.argv
    .find(arg => arg.startsWith(`--${name}`))
    ?.replace(/^[^=]*=?/, '');
const isWebKit = option('webkit') !== undefined;

// ---------------------------------------------------------------------------
// The table

const texts = ['text', 'email', 'number', 'textarea'];
const editable = ['contenteditable', 'plaintext-only'];
const fields = new Set([...texts, 'date', ...editable]);
const leaving = ['blur-tab', 'blur-click'];
const others = ['timer', 'client'];
const callers = {
  ...Object.fromEntries(
    [...texts, 'outside'].map(kind => [
      kind,
      [
        'input',
        ...(kind === 'textarea' ? [] : ['change-enter']),
        'change-tab',
        'change-click',
        ...leaving,
        ...others,
      ],
    ])
  ),
  ...Object.fromEntries(
    editable.map(kind => [kind, ['input', ...leaving, ...others]])
  ),
  // Where it has no parts to type into, no key changes it.
  date: [...(isWebKit ? [] : ['input', 'change']), ...leaving, ...others],
  checkbox: ['input', 'change', ...leaving, ...others],
  select: ['input', 'change', ...leaving, ...others],
  button: ['input', ...leaving, ...others],
  nothing: others,
};
const draws = ['same', 'order', 'labels', 'gone'];
const changes = [
  'nothing',
  'this',
  'other',
  'add-above',
  'add-below',
  'remove-above',
  'remove-below',
  'remove-this',
  'sort',
  'twice',
  'scroll',
];
/** Without a key, items can only come and go below. */
const still = [
  'nothing',
  'this',
  'other',
  'add-below',
  'remove-below',
  'scroll',
];
const actions = ['typing', 'Enter', 'Tab', 'Backspace', 'click', 'undo'];

const table = [];
for (const [focus, whos] of Object.entries(callers)) {
  for (const mode of ['key', 'index', 'refresh']) {
    for (const draw of mode === 'refresh' ? ['same', 'labels'] : draws) {
      for (const change of mode === 'index' ? still : changes) {
        for (const who of whos) {
          for (const next of actions) {
            if (focus !== 'nothing' || next !== 'Tab') {
              table.push({ focus, mode, draw, change, who, next });
            }
          }
        }
      }
    }
  }
}
const nameOf = c => Object.values(c).join(' ');

/** Few cases that have every three values together that the table has. */
function sample() {
  const seen = new Set();
  const triples = c => {
    const values = Object.entries(c).map(String);
    return values.flatMap((a, i) =>
      values
        .slice(i + 1)
        .flatMap((b, j) =>
          values.slice(i + j + 2).map(d => [a, b, d].join('|'))
        )
    );
  };
  // In an order that is mixed and always the same. First those with much new.
  let left = table
    .map((c, i) => [(i * 7919) % table.length, triples(c), c])
    .sort((a, b) => a[0] - b[0]);
  const chosen = [];
  for (let least = 20; least > 0; least--) {
    left = left.filter(([, all, c]) => {
      if (all.filter(triple => !seen.has(triple)).length < least) {
        return true;
      }
      all.forEach(triple => seen.add(triple));
      chosen.push(c);
      return false;
    });
  }
  return chosen;
}

// ---------------------------------------------------------------------------
// The page

/** Runs in the page. */
function harness() {
  // The host waits half a second for a double click. Here nobody is so slow.
  const later = window.setTimeout.bind(window);
  window.setTimeout = (run, delay, ...rest) =>
    later(run, delay === 500 ? 100 : delay, ...rest);
  const frame = () => new Promise(done => requestAnimationFrame(done));
  const tick = () => new Promise(done => setTimeout(done));
  let outside;
  const end = document.createElement('button');
  end.textContent = 'End';
  document.body.append(end);
  // One for both tables.
  window.list = undefined;
  let timer;
  let main;

  window.start = (c, isReference, changed) => {
    clearInterval(timer);
    list?.dispose();
    list?.remove();
    const items = Array.from({ length: 16 }, (_, i) => ({
      id: 'i' + i,
      main: '',
      other: '',
      done: false,
      hits: 0,
      star: 0,
    }));
    const [who] = c.who.split('-');
    let draw = 'same';
    let applied = false;
    window.armed = false;
    window.items = items;
    window.lost = [];
    const update = () => isReference || list.update(items.length);
    const mutate = () => {
      const item = id => ({ ...items[0], id, main: '', other: '', star: 0 });
      const mine = items.find(({ id }) => id === 'i3');
      const at = id => items.findIndex(other => other.id === id);
      const all = {
        nothing() {},
        this() {
          mine.main = changed;
          mine.done = !mine.done;
        },
        other: () => (items[at('i4')].main = changed),
        'add-above': () => items.unshift(item('new')),
        'add-below': () => items.splice(at('i5'), 0, item('new')),
        'remove-above': () => items.shift(),
        'remove-below': () => items.splice(at('i5'), 1),
        'remove-this': () => items.splice(at('i3'), 1),
        sort: () => items.reverse(),
        twice() {
          items.unshift(item('new1'));
          update();
          items.splice(at('i5'), 0, item('new2'));
        },
        async scroll() {
          update();
          list.scrollTop = 1e6;
          await frame();
          await frame();
          update();
          list.scrollTop = 0;
        },
      };
      all[c.change]();
    };
    const apply = () => {
      if (!applied && !isReference) {
        draw = c.draw;
        mutate();
      }
      applied = true;
      update();
    };
    window.apply = apply;
    window.wasApplied = () => applied;
    const listen = (control, save) => {
      control.addEventListener('input', () => {
        save();
        if (armed && who === 'input') apply();
      });
      for (const type of ['change', 'blur']) {
        control.addEventListener(type, () => {
          if (armed && who === type) {
            save();
            apply();
          }
        });
      }
    };
    const change = (id, set) => () => {
      const item = items.find(other => other.id === id);
      if (item) set(item);
      else lost.push(id);
    };

    const make = item => {
      const { id } = item;
      let control;
      if (c.focus === 'button' || c.focus === 'nothing') {
        control = document.createElement('button');
        control.onclick = change(id, own => {
          own.hits++;
          if (armed && who === 'input') apply();
        });
        listen(control, () => {});
      } else if (c.focus === 'checkbox') {
        control = document.createElement('input');
        control.type = 'checkbox';
        listen(
          control,
          change(id, own => (own.done = control.checked))
        );
      } else if (c.focus === 'select') {
        control = document.createElement('select');
        // Use distinct initial and follow-up choices. After a programmatic
        // change to 'R', WebKit can silently reselect the last user choice.
        for (const value of ['', '6', '7', 'R']) control.add(new Option(value));
        listen(
          control,
          change(id, own => (own.main = control.value))
        );
      } else if (/editable|plaintext/.test(c.focus)) {
        control = document.createElement('div');
        control.contentEditable =
          c.focus === 'contenteditable' ? 'true' : c.focus;
        control.style.whiteSpace = 'pre-wrap';
        listen(
          control,
          change(id, own => (own.main = control.innerHTML))
        );
      } else {
        control = document.createElement(
          c.focus === 'textarea' ? 'textarea' : 'input'
        );
        if (c.focus === 'textarea') {
          // WebKit draws two lines higher than a row, so clicks met the next one.
          control.style.boxSizing = 'border-box';
          control.style.height = '20px';
        }
        if (['email', 'number', 'date'].includes(c.focus)) {
          control.type = c.focus;
        }
        listen(
          control,
          change(id, own => (own.main = control.value))
        );
      }
      const other = document.createElement('input');
      other.oninput = change(id, own => (own.other = other.value));
      const star = document.createElement('button');
      star.onclick = change(id, own => own.star++);
      const made = { main: control, other, star };
      if (c.draw === 'order') {
        for (const [name, element] of Object.entries(made)) element.name = name;
        control.setAttribute('name', 'main');
      }
      for (const [key, element] of Object.entries(made)) {
        element.dataset.k = key;
        element.style.width = '80px';
        element.style.display = 'inline-block';
      }
      return made;
    };
    /** Show an item, in a new row or in one that is there. */
    const fill = (row, item) => {
      const { main, other, star } = Object.fromEntries(
        [...row.children].map(element => [element.dataset.k, element])
      );
      row.dataset.id = item.id;
      const label = draw === 'labels' ? 'New ' : '';
      // Only what differs, as the docs say: WebKit loses the click on a button
      // whose text is written while it is pressed.
      const name = (button, text) => {
        if (button.textContent !== text) button.textContent = text;
      };
      name(star, label + 'Star');
      other.setAttribute('aria-label', label + 'Other');
      if (other.value !== item.other) other.value = item.other;
      if (!main) return;
      if (main.localName === 'button') name(main, label + 'Main');
      else if (main.type === 'checkbox') main.checked = item.done;
      else if (main.localName === 'div') {
        if (main.innerHTML !== item.main) main.innerHTML = item.main;
      } else if (main.value !== item.main) main.value = item.main;
    };

    list = ui.controls.virtualList({
      count: items.length,
      estimateSize: 40,
      ...(c.mode !== 'index' && { key: index => items[index].id }),
      render(index) {
        const row = document.createElement('div');
        const { main, other, star } = make(items[index]);
        row.style.height = '40px';
        row.append(
          ...(draw === 'order'
            ? [star, other, main]
            : draw === 'gone'
              ? [other, star]
              : [main, other, star])
        );
        fill(row, items[index]);
        return row;
      },
      ...(c.mode === 'refresh' && {
        refresh(row, index) {
          const active = document.activeElement;
          // As a plugin does that leaves the field to its user.
          const { value } = active;
          const item = items[index];
          fill(
            row,
            row.contains(active) &&
              active.dataset.k === 'main' &&
              active !== null
              ? {
                  ...item,
                  main:
                    active.localName === 'div'
                      ? active.innerHTML
                      : active.localName === 'select'
                        ? item.main
                        : value,
                }
              : item
          );
        },
      }),
    });
    list.style.height = '320px';
    outside?.remove();
    outside = document.createElement('input');
    for (const type of ['input', 'change', 'blur']) {
      outside.addEventListener(type, () => {
        if (armed && who === type) apply();
      });
    }
    end.after(outside, list);
    main = list.querySelector('[data-id=i3] [data-k=main]');
    if (c.focus === 'outside') outside.focus();
    else if (c.focus !== 'nothing') main.focus();
    else document.activeElement.blur();
  };
  window.repeat = () => {
    apply();
    timer = setInterval(apply, 3);
  };
  window.settle = async slow => {
    if (slow) for (let i = 0; i < 5; i++) await frame();
    await tick();
    await tick();
    await tick();
  };

  window.state = () => {
    const active = document.activeElement;
    const row = active.closest('.ext-virtual-row');
    const item = active.closest('[data-id]');
    const view = list.getBoundingClientRect();
    const box = (row ?? list).getBoundingClientRect();
    return {
      focus:
        active === outside
          ? 'outside'
          : active === list
            ? 'root'
            : active === row
              ? 'row ' + row.firstElementChild.dataset.id
              : item
                ? `${item.dataset.id} ${active.dataset.k}`
                : 'nothing',
      kept: active === main,
      seen: box.bottom > view.top && box.top < view.bottom,
      items: structuredClone(items),
      outside: outside.value,
      lost: [...lost],
    };
  };
  window.spot = (id, key) => {
    const box = list
      .querySelector(`[data-id=${id}] [data-k=${key}]`)
      .getBoundingClientRect();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  /** Leave the list, and say which rows do not show their item. */
  window.leave = async () => {
    armed = false;
    clearInterval(timer);
    end.focus();
    await tick();
    list.update(items.length);
    await new Promise(done => setTimeout(done, 120));
    await settle();
    const rows = [...list.querySelectorAll('.ext-virtual-row')];
    const wrong = [];
    let before = -1;
    for (const row of rows) {
      const place = row.getAttribute('aria-posinset') - 1;
      const content = row.firstElementChild;
      const item = items[place];
      const shown = Object.fromEntries(
        [...content.children].map(element => [
          element.dataset.k,
          element.type === 'checkbox'
            ? element.checked
            : element.localName === 'div'
              ? element.innerHTML
              : element.localName === 'button'
                ? element.textContent
                : element.value,
        ])
      );
      const label = window.drawn === 'labels' ? 'New ' : '';
      const want = {
        main:
          window.kind === 'checkbox'
            ? item?.done
            : ['button', 'nothing'].includes(window.kind)
              ? label + 'Main'
              : item?.main,
        other: item?.other,
        star: label + 'Star',
      };
      if (window.drawn === 'gone') delete want.main;
      const order = window.drawn === 'order' ? 'star,other,main' : null;
      if (
        content.dataset.id !== item?.id ||
        place <= before ||
        row.getAttribute('aria-setsize') !== String(items.length) ||
        Object.entries(want).some(([key, value]) => shown[key] !== value) ||
        Object.keys(shown).join() !== (order ?? Object.keys(want).join())
      ) {
        wrong.push([place, before, content.dataset.id, shown, want]);
      }
      before = place;
    }
    return rows.length < 8 ? ['too few rows', rows.length] : wrong.slice(0, 2);
  };
}

// ---------------------------------------------------------------------------
// What the user does

/** What another device writes. */
const changedTo = ({ focus }) =>
  ({ number: '99', date: '2020-02-02' })[focus] ?? 'R';
const isLeaving = who => /-(tab|click)$/.test(who);
const typed = { date: '026', checkbox: ' ', button: ' ' };
async function press(page, keys) {
  for (const key of keys) {
    await page.keyboard.press(key === ' ' ? 'Space' : key);
  }
}
/** Tab to the next control. A date has several stops. */
async function tab(page, { focus }) {
  const from = focus === 'date' && (await page.evaluate(() => state().focus));
  do {
    await press(page, ['Tab']);
  } while (from && (await page.evaluate(() => state().focus)) === from);
}
async function click(page, id, key) {
  await page.mouse.move(...(await page.evaluate(a => spot(...a), [id, key])));
  await page.mouse.down();
  await page.mouse.up();
}

async function begin(page, c, isReference) {
  await page.evaluate(
    ([c, isReference, changed]) => {
      start(c, isReference, changed);
      window.kind = c.focus;
      window.drawn = c.draw;
    },
    [c, isReference, changedTo(c)]
  );
  if (isWebKit && c.focus === 'select') {
    // WebKit can deliver keydown and keyup to a freshly focused select
    // without performing either navigation or Tab until it has been drawn.
    await page.evaluate(
      () =>
        new Promise(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );
  }
  const isText = fields.has(c.focus) && c.focus !== 'date';
  if (isText || c.focus === 'outside') {
    await press(page, c.focus === 'number' ? '1234' : 'abcd');
    await press(page, ['ArrowLeft', 'ArrowLeft']);
  } else if (c.focus === 'date') {
    await press(page, '1224');
  }
  await page.evaluate(() => (armed = true));
  if (c.who === 'timer' && !isReference) {
    await page.evaluate(() => repeat());
  } else if (c.who === 'client' && !isReference) {
    await page.evaluate(() => apply());
  } else if (c.who === 'change-enter') {
    await press(page, ['Enter']);
  } else if (c.who.endsWith('-tab')) {
    await tab(page, c);
  } else if (c.who.endsWith('-click')) {
    await click(page, 'i4', 'other');
  } else if (/^(input|change)$/.test(c.who)) {
    if (c.focus === 'select') {
      // Move from the empty option to '6'. WebKit can ignore type-ahead,
      // leaving both the reference and the test without the intended event.
      await press(page, ['ArrowDown']);
      assert.ok(await page.evaluate(() => wasApplied()), `missing ${c.who}`);
    } else {
      await press(page, [{ date: '2' }[c.focus] ?? typed[c.focus] ?? '7']);
    }
  }
  return settled(page, c);
}
async function settled(page, c) {
  return page.evaluate(async slow => {
    await settle(slow);
    return state();
  }, c.change === 'scroll');
}
/** The key that writes or presses, where the focus is. */
const keysAt = (c, focus) =>
  focus.endsWith(' star')
    ? ' '
    : focus.endsWith(' main')
      ? (typed[c.focus] ?? '7')
      : '7';

// ---------------------------------------------------------------------------
// The model

const start = Array.from({ length: 16 }, (_, i) => 'i' + i);
function moved(change) {
  const ids = [...start];
  if (change === 'add-above') ids.unshift('new');
  if (change === 'twice') ids.unshift('new1');
  if (change === 'add-below') ids.splice(ids.indexOf('i5'), 0, 'new');
  if (change === 'twice') ids.splice(ids.indexOf('i5'), 0, 'new2');
  if (change === 'remove-above') ids.shift();
  if (change === 'remove-below') ids.splice(ids.indexOf('i5'), 1);
  if (change === 'remove-this') ids.splice(ids.indexOf('i3'), 1);
  if (change === 'sort') ids.reverse();
  return ids;
}
const orders = {
  order: ['star', 'other', 'main'],
  gone: ['other', 'star'],
};
const drawnAs = draw => orders[draw] ?? ['main', 'other', 'star'];

function afterChange(c, ids) {
  if (c.focus === 'nothing') return 'nothing';
  const at = c.who.endsWith('-click')
    ? 'i4 other'
    : c.focus === 'outside'
      ? c.who.endsWith('-tab')
        ? 'root'
        : 'outside'
      : c.who.endsWith('-tab')
        ? 'i3 other'
        : 'i3 main';
  const [id, key] = at.split(' ');
  return !key || ids.includes(id) ? at : 'row ' + ids[start.indexOf(id)];
}
function afterTab(c, ids, focus) {
  if (focus === 'outside') return 'root';
  const first = id => `${id} ${drawnAs(c.draw)[0]}`;
  if (focus === 'root') return first(ids[0]);
  const [id, key] = focus.split(' ');
  if (id === 'row') return first(key);
  // A row in use has the controls that it had.
  const keys = drawnAs('same');
  const next = keys[keys.indexOf(key) + 1];
  return next ? `${id} ${next}` : first(ids[ids.indexOf(id) + 1]);
}

const references = new Map();
/** What the keys make of a field that nothing is done to. */
function reference(page, c) {
  const { focus, who, next } = c;
  const name = [focus, who, next].join();
  if (!references.has(name)) {
    references.set(
      name,
      (async () => {
        const plain = { focus, who, next, draw: 'same', change: 'nothing' };
        const first = await begin(page, plain, true);
        await act(page, plain, first.focus, 'i3');
        const second = await settled(page, plain);
        return [first, second].map(({ items, outside }) => ({
          ...items[3],
          outside,
        }));
      })()
    );
  }
  return references.get(name);
}
async function act(page, c, focus, id) {
  if (c.next === 'click') {
    await click(page, id, 'star');
  } else if (c.next === 'undo') {
    // More often than there are keys: how many one step takes back depends on
    // the time between them.
    await press(
      page,
      Array.from({ length: 7 }, () => 'ControlOrMeta+z')
    );
  } else if (c.next === 'Tab') {
    await tab(page, c);
  } else {
    await press(page, c.next === 'typing' ? keysAt(c, focus) : [c.next]);
  }
}

async function run(page, c, clickFocuses) {
  const [first, second] = await reference(page, c);
  const ids = moved(c.change);
  let focus = afterChange(c, ids);
  const errors = [];
  const same = (what, is, want) => {
    if (JSON.stringify(is) !== JSON.stringify(want))
      errors.push([what, is, want]);
  };
  const isMain = focus === 'i3 main';
  const onField = isMain && fields.has(c.focus);
  // What the user sees and changes is what was there before the update.
  const asBefore = onField || (isMain && c.mode !== 'refresh');

  const before = await begin(page, c, false);
  same('focus', before.focus, focus);
  if (isMain) same('the control is kept', before.kept, true);
  same('seen', before.seen, true);

  // Click in the row with the focus.
  const [a, b] = focus.split(' ');
  const row = !b ? ids[3] : a === 'row' ? b : a;
  await act(page, c, focus, row);
  const after = await settled(page, c);
  const left = isLeaving(c.who);
  const acts =
    c.next === 'typing' || (c.next === 'Enter' && !focus.endsWith(' other'));
  // Undo in another field goes back to the one before.
  const isUndoElsewhere = c.next === 'undo' && !onField;
  if (!isUndoElsewhere) {
    const target = focus;
    if (c.next === 'Tab') focus = afterTab(c, ids, focus);
    if (c.next === 'click') {
      focus = clickFocuses ? `${row} star` : `row ${row}`;
    }
    same('focus after', after.focus, focus);

    const want = Object.fromEntries(
      ids.map(id => [
        id,
        { main: '', other: '', done: false, hits: 0, star: 0 },
      ])
    );
    const mine = want.i3;
    if (mine) {
      const { main, done, hits } = first;
      Object.assign(mine, { main, done, hits });
      if (c.change === 'this') {
        mine.main = changedTo(c);
        mine.done = !mine.done;
      }
      if (asBefore && c.focus !== 'button') {
        if (second.main !== first.main) mine.main = second.main;
        if (second.done !== first.done) mine.done = second.done;
      } else if (isMain && c.next === 'typing' && c.focus === 'select') {
        mine.main = '7';
      } else if (isMain && c.next === 'typing' && c.focus === 'checkbox') {
        mine.done = !mine.done;
      } else if (isMain && c.focus === 'button' && acts) {
        mine.hits++;
      }
    }
    if (c.change === 'other') want.i4.main = changedTo(c);
    if (c.next === 'typing' && target.endsWith(' other')) {
      want[target.split(' ')[0]].other = '7';
    }
    if (c.next === 'click') want[row].star++;
    if (c.focus === 'select' && c.next === 'Enter')
      await press(page, ['Escape']);
    const is = Object.fromEntries(
      after.items.map(({ id, ...item }) => [id, item])
    );
    same('order', Object.keys(is), ids);
    for (const id of ids) {
      const other = {
        main: is[id]?.main,
        other: is[id]?.other,
        done: is[id]?.done,
        hits: is[id]?.hits,
        star: is[id]?.star,
      };
      // A date that is left reports the user's value once more.
      const again =
        c.focus === 'date' && c.who === 'change' && c.change === 'this';
      if (!(again && id === 'i3' && other.main === first.main)) {
        same(`item ${id}`, other, want[id]);
      }
    }
    same('outside', after.outside, second.outside);
  }
  if (!left) same('lost', after.lost, []);
  same('rows once left', await page.evaluate(() => leave()), []);
  return errors;
}

// ---------------------------------------------------------------------------
// What a press leads to

const gestures = {
  submit: ['mouse', 'Enter', 'Space', 'Enter in the field'],
  // Also where the list does not take the focus, as a toolbar does not.
  'double click': ['mouse', 'mouse without focus'],
  'box by its row': ['mouse', 'mouse without focus'],
  box: ['mouse', 'mouse without focus', 'Space'],
  choice: ['mouse', 'mouse without focus', 'ArrowRight'],
  // The field clicks the button that saves, as the focus goes elsewhere.
  'save on blur': ['Tab', 'mouse', 'mouse in another row'],
};
/** When the plugin calls update(). */
const times = ['down', 'click', 'saved', 'timer'];
const pressTable = [];
for (const [gesture, ways] of Object.entries(gestures)) {
  for (const way of ways) {
    for (const mode of ['key', 'index', 'refresh']) {
      for (const time of times) {
        for (const change of mode === 'index' ? still : changes) {
          if (
            change !== 'scroll' &&
            change !== 'twice' &&
            change !== 'remove-this' &&
            // The row goes away from under the pointer, as in any page.
            !(
              ['down', 'click', 'saved'].includes(time) &&
              ['sort', 'remove-above'].includes(change)
            ) &&
            // `click` comes before `change`: a refresh in between writes what is
            // stored, which is not yet what the user chose. See the docs.
            !(
              mode === 'refresh' &&
              time === 'click' &&
              /box|choice/.test(gesture)
            )
          ) {
            pressTable.push({ gesture, way, mode, time, change });
          }
        }
      }
    }
  }
}

/** Runs in the page. */
function pressHarness() {
  let timer;
  window.startPress = ({ gesture, way, mode, time, change }) => {
    clearInterval(timer);
    list?.dispose();
    list?.remove();
    const item = id => ({
      id,
      text: 'a',
      draft: 'a',
      next: '',
      done: false,
      choice: 'x',
      doubles: 0,
    });
    const items = Array.from({ length: 16 }, (_, i) => item('i' + i));
    window.items = items;
    window.lost = [];
    const at = id => items.findIndex(other => other.id === id);
    let applied = false;
    const apply = () => {
      if (!applied) {
        applied = true;
        if (change === 'this') items[at('i3')].note = 'New';
        if (change === 'other') items[at('i4')].text = 'R';
        if (change === 'other') items[at('i4')].draft = 'R';
        if (change === 'add-above') items.unshift(item('new'));
        if (change === 'add-below') items.splice(at('i5'), 0, item('new'));
        if (change === 'remove-above') items.shift();
        if (change === 'remove-below') items.splice(at('i5'), 1);
        if (change === 'sort') items.reverse();
      }
      list.update(items.length);
    };
    const on = when => () => {
      if (when === time) apply();
    };
    const make = (name, set = {}, ...content) => {
      const element = Object.assign(document.createElement(name), set);
      element.append(...content);
      return element;
    };
    const fill = (row, index) => {
      const own = items[index];
      row.dataset.id = own.id;
      const show = (key, name, value) => {
        const element = row.querySelector(`[data-k=${key}]`);
        if (element[name] !== value) element[name] = value;
      };
      show('text', 'value', own.draft);
      show('next', 'value', own.next);
      show('box', 'checked', own.done);
      show('x', 'checked', own.choice === 'x');
      show('y', 'checked', own.choice === 'y');
      show('note', 'value', own.note ?? '');
    };
    list = ui.controls.virtualList({
      count: items.length,
      estimateSize: 40,
      ...(mode !== 'index' && { key: index => items[index].id }),
      ...(mode === 'refresh' && { refresh: fill }),
      render(index) {
        const { id } = items[index];
        const save = set => () => {
          const own = items.find(other => other.id === id);
          if (own) set(own);
          else lost.push(id);
          on('saved')();
        };
        const control = (key, type, set) => {
          const element = make('input', { type, ...set });
          element.dataset.k = key;
          element.style.cssText = `appearance: auto; width: ${type === 'text' ? 60 : 20}px`;
          return element;
        };
        const text = control('text', 'text', {
          oninput: () =>
            (items.find(other => other.id === id).draft = text.value),
          onblur: () => gesture === 'save on blur' && button.click(),
        });
        const next = control('next', 'text', {
          oninput: () =>
            (items.find(other => other.id === id).next = next.value),
        });
        const button = make('button', {}, 'Save');
        button.dataset.k = 'save';
        const form = make(
          'form',
          {
            onsubmit: event => {
              event.preventDefault();
              save(own => (own.text = text.value))();
            },
          },
          text,
          next,
          button
        );
        const box = control('box', 'checkbox', {
          onchange: save(own => (own.done = box.checked)),
        });
        const choice = value =>
          control(value, 'radio', {
            name: 'choice-' + id,
            onchange: save(own => (own.choice = value)),
          });
        const name = make('span', {}, 'Item');
        name.dataset.k = 'name';
        const note = make('output');
        note.dataset.k = 'note';
        const marks = [box, choice('x'), choice('y')];
        const row = make('div', {}, form, ...marks, name, note);
        form.style.display = 'inline';
        row.style.height = '40px';
        row.onpointerdown = row.onkeydown = on('down');
        row.onclick = event => {
          on('click')();
          if (gesture === 'box by its row' && event.target === name)
            box.click();
        };
        fill(row, index);
        return row;
      },
    });
    if (way === 'mouse without focus') {
      list.onmousedown = event => event.preventDefault();
    }
    list.ondblclick = event => {
      const id = event.target.closest('[data-id]')?.dataset.id;
      const own = items.find(other => other.id === id);
      if (own) own.doubles++;
      else lost.push('dblclick');
      on('saved')();
    };
    list.style.height = '320px';
    document.body.append(list);
    if (time === 'timer') {
      apply();
      list.scrollToIndex(at('i3') - 3);
      timer = setInterval(apply, 3);
    }
  };
  window.isPlaced = id =>
    list.querySelector(`[data-id=${id}]`)?.parentElement.ariaPosInSet ===
    String(items.findIndex(other => other.id === id) + 1);
  /** Leave the list, and give the items and what is shown. */
  window.endPress = async () => {
    clearInterval(timer);
    document.activeElement.blur();
    await new Promise(done => setTimeout(done, 120));
    list.update(items.length);
    await new Promise(done => setTimeout(done, 20));
    return {
      lost,
      items: Object.fromEntries(
        items.map(({ id, text, next, done, choice, doubles }) => [
          id,
          { text, next, done, choice, doubles },
        ])
      ),
      wrong: [...list.querySelectorAll('[role=listitem]')]
        .filter(row => {
          const own = items[row.ariaPosInSet - 1];
          const at = key => row.querySelector(`[data-k=${key}]`);
          return !(
            row.firstElementChild.dataset.id === own.id &&
            at('text').value === own.draft &&
            at('next').value === own.next &&
            at('box').checked === own.done &&
            at(own.choice).checked &&
            at('note').value === (own.note ?? '')
          );
        })
        .map(row => row.ariaPosInSet),
    };
  };
}

async function runPress(page, { gesture, way, change, ...c }) {
  await page.evaluate(c => startPress(c), { gesture, way, change, ...c });
  const to = (key, id = 'i3') =>
    page.evaluate(
      ([id, key]) =>
        list.querySelector(`[data-id=${id}] [data-k=${key}]`).focus(),
      [id, key]
    );
  const mouse = (key, id = 'i3') => click(page, id, key);
  const want = { text: 'a', next: '', done: false, choice: 'x', doubles: 0 };
  // Until it no longer keeps the row that it was to show in its place.
  if (change === 'sort') await page.waitForTimeout(150);
  // Until the rows are where their items are now: no click may go to an old place.
  await page.waitForFunction(() => isPlaced('i3'));
  if (gesture === 'submit' || gesture === 'save on blur') {
    await to('text');
    await press(page, ['End', 'X']);
    want.text = 'aX';
  }
  if (gesture === 'submit') {
    if (way === 'mouse') await mouse('save');
    else if (way === 'Enter in the field') await press(page, ['Enter']);
    else {
      await to('save');
      await press(page, [way]);
    }
  } else if (gesture === 'save on blur') {
    if (way === 'Tab') await press(page, ['Tab']);
    else await mouse('next', way === 'mouse' ? 'i3' : 'i4');
    await page.waitForTimeout(10);
    await press(page, 'ok');
    if (way !== 'mouse in another row') want.next = 'ok';
  } else if (gesture === 'double click') {
    await mouse('name');
    await page.waitForTimeout(20);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    want.doubles = 1;
  } else if (gesture === 'box by its row') {
    await mouse('name');
    want.done = true;
  } else {
    const [first, last] = gesture === 'box' ? ['box', 'box'] : ['x', 'y'];
    if (way.startsWith('mouse')) await mouse(last);
    else {
      await to(first);
      await press(page, [way]);
    }
    Object.assign(want, gesture === 'box' ? { done: true } : { choice: 'y' });
  }
  await page.waitForTimeout(10);
  const { items, lost, wrong } = await page.evaluate(() => endPress());
  const errors = [];
  for (const [id, item] of Object.entries(items)) {
    const other = {
      text: id === 'i4' && change === 'other' ? 'R' : 'a',
      next: id === 'i4' && way === 'mouse in another row' ? 'ok' : '',
      done: false,
      choice: 'x',
      doubles: 0,
    };
    const expected = id === 'i3' ? want : other;
    if (JSON.stringify(item) !== JSON.stringify(expected)) {
      errors.push([id, item, expected]);
    }
  }
  if (lost.length) errors.push(['lost', lost]);
  if (wrong.length) errors.push(['rows once left', wrong]);
  return errors;
}

// ---------------------------------------------------------------------------

const single = option('case');
const chosen = all =>
  single ? all.filter(c => nameOf(c).includes(single)) : all;
const cases = [
  ...chosen(pressTable),
  ...(single || option('full') !== undefined ? chosen(table) : sample()),
];
const began = Date.now();
const browser = await (isWebKit ? webkit : chromium).launch();
const queue = cases.values();
const failures = [];
async function worker() {
  const context = await browser.newContext({
    viewport: { width: 700, height: 500 },
  });
  const page = await context.newPage();
  const thrown = [];
  page.setDefaultTimeout(20_000);
  page.on('pageerror', error => {
    if (!String(error).includes('ResizeObserver loop'))
      thrown.push(String(error));
  });
  await page.route('**/*', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' })
  );
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: script });
  await page.evaluate(`(${harness})(); (${pressHarness})()`);
  // Some engines do not focus a button that is clicked.
  await page.evaluate(c => start(c, true), { focus: 'nothing', who: 'client' });
  await click(page, 'i3', 'star');
  const clickFocuses = await page.evaluate(() => state().focus === 'i3 star');
  for (const c of queue) {
    let errors;
    try {
      errors = await (c.gesture
        ? runPress(page, c)
        : run(page, c, clickFocuses));
    } catch (error) {
      errors = [String(error).slice(0, 300)];
    }
    errors.push(...thrown.splice(0));
    if (errors.length) failures.push([c, errors]);
  }
  await context.close();
}
await Promise.all(
  Array.from(
    { length: isWebKit ? 6 : option('full') !== undefined ? 24 : 8 },
    worker
  )
);
await browser.close();

for (const [c, errors] of failures.slice(
  0,
  Number(process.env.BA_SHOW ?? 12)
)) {
  console.log('not ok', nameOf(c), JSON.stringify(errors).slice(0, 700));
}
if (failures.length) {
  for (const key of [...Object.keys(table[0]), 'gesture', 'way', 'time']) {
    const counts = {};
    for (const [c] of failures) counts[c[key]] = (counts[c[key]] ?? 0) + 1;
    console.log(key, JSON.stringify(counts));
  }
}
console.log(
  `${cases.length} of ${table.length + pressTable.length} cases, ${failures.length} failed,`,
  `${Math.round((Date.now() - began) / 1000)} s`
);
assert.equal(failures.length, 0);
