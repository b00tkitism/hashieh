// Every combination of where the focus is, what is selected, what changes and
// which key comes next, against one rule:
//
//   Only an action of the user in the editor moves the focus or the caret.
//   Whatever else happens, the focused element keeps the focus, and both ends of
//   the selection stay between the same characters. When a surface closes, the
//   focus returns to the text, and so does the selection. The next Shift+Arrow
//   moves the end at which the user was.
//
// The expected result comes from a model of the note, not from the editor.
//
// Usage: node test/caret-table.mjs [--webkit] [--full] [--case=<name>]
// Without --full it runs a sample with every pair of values. BA_SHARD=1/4 runs
// a part of the table, and BA_LOG=<file> saves the failures as JSON.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

import { check, finish, isWebKit, mod } from './editor-page.mjs';

const option = name =>
  process.argv
    .find(arg => arg.startsWith(`--${name}`))
    ?.replace(/^[^=]*=?/, '');
const isFull = option('full') !== undefined;
const single = option('case');

// ---------------------------------------------------------------------------
// The table

const selections = [
  // What the user has selected in the note.
  'line:caret',
  'line:range',
  'line:lines',
  // From the end to the start.
  'line:back',
  'line:back-lines',
  'line:block',
  'line:none',
  'table:caret',
  'table:range',
  'table:back',
  'database:caret',
  'database:range',
  'database:back',
  // The title is outside of the editor of the note.
  'title:caret',
  'title:range',
  'title:back',
  // What a plugin selects, and where the user was before.
  'line:plugin-same',
  'line:plugin-other',
  // At once before the change.
  'line:plugin-now',
  'table:plugin-other',
  'database:plugin-other',
];
const surfaces = ['dialog', 'popover', 'sidebar'];
const focuses = [
  'editor',
  ...surfaces.flatMap(surface =>
    ['field', 'shadow', 'frame', 'button'].map(kind => `${surface}:${kind}`)
  ),
  'nothing',
  // Another tab or window.
  'away',
];
const edits = ['before', 'at', 'behind', 'after', 'replace'];
const structures = ['remove', 'split-before', 'split-after', 'merge', 'join'];
const changes = [
  'user:type',
  'redraw',
  'late-paste',
  ...['plugin', 'peer'].flatMap(who =>
    ['other', ...edits, ...structures].map(what => `${who}:${what}`)
  ),
];
// `extend` is Shift+ArrowLeft and then Backspace.
const keys = ['type', 'Enter', 'Backspace', 'extend', 'undo'];
const nexts = [
  ...keys,
  ...keys.map(key => `return+${key}`),
  // The user returns in the moment of the change.
  'return-now+type',
];

const isPluginSelection = selection => selection.includes(':plugin-');
/** Why a combination cannot happen, or undefined. */
function impossible([selection, focus, change, next]) {
  const [home] = selection.split(':');
  const inCell = home !== 'line' && !isPluginSelection(selection);
  const what = change.split(':')[1];
  if (focus === 'editor' && next.startsWith('return')) {
    return 'nothing has to return to the editor';
  }
  if (focus === 'away' && !next.startsWith('return')) {
    return 'another window has the keys';
  }
  if (
    next.endsWith('extend') &&
    (['line:none', 'line:block'].includes(selection) ||
      (focus === 'nothing' && next === 'extend'))
  ) {
    return 'only a selection in the text that has the focus can be extended';
  }
  if (isWebKit && inCell && focus === 'nothing') {
    return 'WebKit takes the selection away with the focus';
  }
  if (change === 'user:type' && focus !== 'editor') {
    return 'the user only types where the focus is';
  }
  if (change === 'user:type' && selection === 'line:plugin-now') {
    return 'a key does not come at once';
  }
  if (
    inCell &&
    (what?.startsWith('split') || ['merge', 'join'].includes(what))
  ) {
    return 'a cell is neither split nor merged';
  }
  if (home === 'title' && what === 'remove') {
    return 'a note always has its title';
  }
  if (home === 'title' && change === 'late-paste') {
    return 'plugins do not get what is pasted into a title';
  }
  if (
    change === 'late-paste' &&
    ['line:none', 'line:block'].includes(selection)
  ) {
    return 'without a caret, a paste has no place in the text';
  }
  return undefined;
}

const product = lists =>
  lists.reduce(
    (rows, list) => rows.flatMap(row => list.map(item => [...row, item])),
    [[]]
  );
const all = product([selections, focuses, changes, nexts]).filter(
  row => !impossible(row)
);
/** The first rows that together have every pair of values which can happen. */
function pairs(rows) {
  const pairsOf = row =>
    row.flatMap((a, i) =>
      row.slice(i + 1).map((b, j) => `${i}${a}|${i + j}${b}`)
    );
  // A fixed order that is not that of the table, so that each run is the same.
  const mixed = rows
    .map((row, i) => [(i * 7919) % 104729, row])
    .sort(([a], [b]) => a - b)
    .map(([, row]) => row);
  const seen = new Set();
  return mixed.filter(row => {
    const added = pairsOf(row).filter(pair => !seen.has(pair));
    added.forEach(pair => seen.add(pair));
    return added.length > 0;
  });
}

// ---------------------------------------------------------------------------
// The model

const target = 'alpha bravo charlie';
const word = 'bravo';
const at = 8;
const from = target.indexOf(word);
const to = from + word.length;

/** A caret has no direction. */
const withDirection = (from, to, back) => ({
  from,
  to,
  back: back && String(from) !== String(to),
});

/** What is in the note and selected after the change and the key. */
function expected([selection, focus, change, next]) {
  const [home, kind] = selection.split(':');
  const [key, returns] = next.split('+').reverse();
  const inCell = home !== 'line' && !isPluginSelection(selection);
  let blocks = [
    { id: 0, text: 'zero line' },
    { id: 1, text: inCell ? 'some line' : target },
    { id: 2, text: 'delta echo' },
    { id: 3, text: 'other line' },
  ];
  if (home !== 'line') {
    blocks.push({ id: home, text: inCell ? target : 'in a cell' });
  }
  const own = inCell ? home : 1;
  const get = id => blocks.find(block => block.id === id);
  let selected =
    kind === 'none'
      ? null
      : kind === 'block'
        ? { block: own }
        : kind === 'caret'
          ? { from: [own, at], to: [own, at] }
          : kind.endsWith('lines')
            ? { from: [own, at], to: [2, 5] }
            : { from: [own, from], to: [own, to] };
  const isBack = kind.startsWith('back');

  // Both ends stay between the same characters. If those go, the end is where
  // they were. What is put exactly at a caret comes in front of it, as AFFiNE
  // has it for collaborators.
  const move = fn => {
    if (selected?.from) {
      selected = { from: fn(...selected.from), to: fn(...selected.to) };
    }
  };
  const insert = (id, index, text) => {
    const block = get(id);
    block.text = block.text.slice(0, index) + text + block.text.slice(index);
    move((other, i) => [
      other,
      other === id && i >= index ? i + text.length : i,
    ]);
  };
  const remove = (id, start, end) => {
    const block = get(id);
    block.text = block.text.slice(0, start) + block.text.slice(end);
    move((other, i) => [
      other,
      other === id && i > start ? Math.max(start, i - (end - start)) : i,
    ]);
  };
  const removeBlock = id => {
    const [first, last] = [selected?.from?.[0], selected?.to?.[0]];
    blocks = blocks.filter(block => block.id !== id);
    if (selected?.block === id || (first === id && last === id)) {
      selected = null;
    } else if (first === id) {
      selected.from = [last, 0];
    } else if (last === id) {
      selected.to = [first, get(first).text.length];
    }
  };

  const state = () => {
    const ids = blocks.map(({ id }) => id);
    const point = ([id, index]) => [ids.indexOf(id), index];
    return {
      texts: blocks.map(({ text }) => text),
      selected:
        selected?.block !== undefined
          ? { block: ids.indexOf(selected.block) }
          : selected &&
            withDirection(point(selected.from), point(selected.to), isBack),
    };
  };
  const start = state();

  /** Undo brings back this. */
  let before = null;
  const keep = () => {
    const kept = structuredClone(blocks);
    before = () => (blocks = kept);
  };
  const [who, what] = change.split(':');
  if (who === 'plugin') {
    keep();
  }
  const addLine = (id, index) => {
    const { text } = get(id);
    remove(id, index, text.length);
    blocks.splice(blocks.indexOf(get(id)) + 1, 0, {
      id: 'new',
      text: text.slice(index),
    });
  };
  const joinInto = (into, id) => {
    const { text } = get(id);
    removeBlock(id);
    get(into).text += text;
  };
  /** Where a paste goes: to what the user had selected. */
  const pastes = () => {
    if (
      (focus.includes(':') && !next.startsWith('return-now')) ||
      selection === 'database:plugin-other'
    ) {
      // It is refused, with a notice, while the user works outside the note, or
      // if the cell of a database is no longer edited.
      return;
    }
    keep();
    const place = isPluginSelection(selection)
      ? home === 'line'
        ? kind === 'plugin-same'
          ? [1, 2, 1, 2]
          : [0, 2, 0, 2]
        : [home, 2, home, 2]
      : [...selected.from, ...selected.to];
    const [id, start, last, end] = place;
    const text = 'PASTE';
    if (isPluginSelection(selection)) {
      insert(id, start, text);
      return;
    }
    if (id === last) {
      remove(id, start, end);
    } else {
      const rest = get(last).text.slice(end);
      blocks = blocks.filter(block => block.id !== last);
      get(id).text = get(id).text.slice(0, start) + rest;
    }
    const block = get(id);
    block.text = block.text.slice(0, start) + text + block.text.slice(start);
    selected = {
      from: [id, start + text.length],
      to: [id, start + text.length],
    };
  };
  const extend = () => {
    if (!selected?.from) {
      return;
    }
    const ids = blocks.map(({ id }) => id);
    const { from, to } = selected;
    const anchor = isBack ? to : from;
    let [id, index] = isBack ? from : to;
    if (index > 0) {
      index--;
    } else if (typeof id !== 'string' || id === 'new') {
      const above = blocks[ids.indexOf(id) - 1];
      if (above) {
        [id, index] = [above.id, above.text.length];
      }
    }
    const focus = [id, index];
    const order = ([id, index]) => ids.indexOf(id) * 1000 + index;
    selected =
      order(focus) < order(anchor)
        ? { from: focus, to: anchor }
        : { from: anchor, to: focus };
  };
  const press = key => {
    if (key === 'extend') {
      extend();
      press('Backspace');
      return;
    }
    if (key === 'undo') {
      // In a cell, Undo only goes through the steps in its table or database.
      if (
        !inCell ||
        home === 'title' ||
        who !== 'plugin' ||
        edits.includes(what) ||
        (focus === 'nothing' && !returns)
      ) {
        before?.();
      }
      return;
    }
    if (!selected) {
      return;
    }
    keep();
    const kept = structuredClone(blocks);
    if (selected.block !== undefined) {
      const index = blocks.indexOf(get(selected.block));
      // Enter only puts the caret into the block.
      if (key === 'Backspace') {
        blocks.splice(index, 1);
      }
      return;
    }
    const [[id, start], [last, end]] = [selected.from, selected.to];
    const isCaret = id === last && start === end;
    const rest = get(last).text.slice(end);
    if (id !== last) {
      const [i, j] = [id, last].map(name => blocks.indexOf(get(name)));
      blocks.splice(i + 1, j - i);
    }
    const block = get(id);
    let head = block.text.slice(0, start);
    if (key === 'Backspace' && isCaret) {
      head = head.slice(0, -1);
    }
    if (key === 'Enter' && typeof id === 'number') {
      if (id !== last) {
        // AFFiNE leaves the other lines alone.
        const { length } = blocks;
        blocks = structuredClone(kept);
        get(id).text = head;
        blocks.splice(blocks.indexOf(get(id)) + 1, 0, { id: 'line', text: '' });
        assert.ok(blocks.length > length);
        return;
      }
      block.text = head;
      blocks.splice(blocks.indexOf(block) + 1, 0, { id: 'line', text: rest });
      selected = { from: ['line', 0], to: ['line', 0] };
      return;
    }
    if (key === 'Enter' && id === 'title') {
      // AFFiNE moves selected text to the new line instead of deleting it.
      blocks.unshift({ id: 'line', text: block.text.slice(start) });
      block.text = head;
      selected = { from: ['line', 0], to: ['line', 0] };
      return;
    }
    // Enter does not end a cell.
    const typed = { type: '!', Enter: '\n' }[key] ?? '';
    block.text = head + typed + rest;
    const index = (head + typed).length;
    selected = { from: [id, index], to: [id, index] };
  };

  if (change === 'late-paste') {
    pastes();
  } else if (what === 'type') {
    press('type');
  } else if (what === 'other') {
    get(3).text = `NEW ${get(3).text}`;
  } else if (what === 'before') {
    insert(own, 0, 'NEW ');
  } else if (what === 'at') {
    insert(own, at, 'NEW');
  } else if (what === 'after') {
    get(own).text += ' END';
  } else if (what === 'behind') {
    // What comes right behind selected text is not selected.
    const end = structuredClone(selected?.to);
    insert(own, to, 'ING');
    if (end?.[0] === own && end[1] === to) {
      selected.to = end;
    }
  } else if (what === 'replace') {
    insert(own, from, 'B');
    remove(own, from + 1, to + 1);
  } else if (what === 'remove') {
    removeBlock(own);
  } else if (what === 'split-before') {
    addLine(own, from);
  } else if (what === 'split-after') {
    addLine(own, to + 1);
  } else if (what === 'merge') {
    joinInto(0, own);
  } else if (what === 'join') {
    joinInto(own, 2);
  }

  const changed = state();
  press(key);
  return { start, changed, pressed: state().texts, key, returns: !!returns };
}

// ---------------------------------------------------------------------------
// The editor

/** Runs in the page. */
function install({ target, at, from, to, withDirection }) {
  withDirection = new Function(`return ${withDirection}`)();
  let count = 0;
  let name;
  let app;
  const frame = () => new Promise(requestAnimationFrame);
  window.quiet = async (ms = 0) => {
    // The editor looks at the selection of the page every 10 ms.
    await new Promise(resolve => setTimeout(resolve, 25 + ms));
    await frame();
    await frame();
  };
  const host = () => app.querySelector('editor-host');
  const store = () => stores[name];
  const paragraph = id =>
    host().querySelector(`affine-paragraph[data-block-id="${id}"]`);
  const cellRoot = kind =>
    app.querySelector(
      {
        table: 'affine-table-cell [data-v-root]',
        database: 'affine-database [data-v-root]',
        title: 'doc-title [data-v-root]',
      }[kind]
    );
  const rootOf = place =>
    typeof place === 'number'
      ? paragraph(blocks[name][place]).querySelector('[data-v-root]')
      : cellRoot(place);
  /** As the pointer does it: the page has the selection first. */
  const selectIn = (first, start, last = first, end = start, back = false) => {
    const a = rootOf(first).inlineEditor.toDomRange({
      index: start,
      length: 0,
    });
    const b = rootOf(last).inlineEditor.toDomRange({ index: end, length: 0 });
    rootOf(first).closest('[contenteditable="true"]').focus({
      preventScroll: true,
    });
    const [anchor, focus] = back ? [b, a] : [a, b];
    getSelection().setBaseAndExtent(
      anchor.startContainer,
      anchor.startOffset,
      focus.startContainer,
      focus.startOffset
    );
  };
  const yCell = blocks => {
    const table = blocks.get(window.blocks[name].table);
    if (table) return table.get('prop:cells.r:c.text');
    if (window.blocks[name].title) {
      return blocks.get(window.blocks[name].title).get('prop:title');
    }
    return blocks.get(window.blocks[name].row).get('prop:text');
  };

  window.cleanUp = () => {
    window.panel?.dispose();
    window.surface?.remove();
  };
  window.setUp = async (home, kind) => {
    window.panel = window.surface = window.press = window.pasting = undefined;
    window.doc?.dispose?.();
    app?.remove();
    views.page?.dispose();
    getSelection().removeAllRanges();
    document.activeElement?.blur();
    name = `n${count++}`;
    const isPlugin = kind.startsWith('plugin-');
    const inCell = home !== 'line' && !isPlugin;
    addNote(name, [
      'zero line',
      inCell ? 'some line' : target,
      'delta echo',
      'other line',
    ]);
    const cellText = inCell ? target : 'in a cell';
    if (home === 'table') {
      const id = addTable(name);
      const { text } = store().getModelById(id).props.cells['r:c'];
      text.replace(0, text.length, cellText);
      blocks[name].table = id;
    } else if (home === 'database') {
      const id = addDatabase(name);
      const [row] = store().getModelById(id).children;
      row.text.replace(0, row.text.length, cellText);
      blocks[name].row = row.id;
    } else if (home === 'title') {
      const { id, props } = store().root;
      props.title.replace(0, props.title.length, cellText);
      blocks[name].title = id;
    }
    store().resetHistory();
    activate(name);
    await openEditor(name, 'left');
    app = [...document.querySelectorAll('.pane')].at(-1);
    window.presses = 0;
    window.doc = await ctx.docs.get(ctx.workspaces.current, name);
    while (![0, 1, 2, 3].every(i => rootOf(i)?.querySelector('v-text'))) {
      await frame();
    }
    if (home === 'line') {
      const place = {
        lines: [1, at, 2, 5],
        range: [1, from, 1, to],
        back: [1, from, 1, to, true],
        'back-lines': [1, at, 2, 5, true],
        'plugin-same': [1, 2],
        'plugin-other': [0, 2],
        'plugin-now': [0, 2],
      }[kind] ?? [1, at];
      selectIn(...place);
      // The editor only looks at the page now and then.
      for (let i = 0; i < 20 && !host().std.selection.value.length; i++) {
        await quiet();
      }
    } else {
      while (!cellRoot(home)?.querySelector('v-text')) await frame();
      if (home === 'database') return true;
    }
    await quiet();
    return home === 'table';
  };
  window.boxOfCell = home => {
    const box = cellRoot(home).getBoundingClientRect();
    return [box.x + 4, box.y + box.height / 2];
  };
  window.selectInCell = async (home, kind) => {
    const place = {
      caret: [at, at],
      range: [from, to],
      back: [from, to],
    }[kind] ?? [2, 2];
    selectIn(home, place[0], home, place[1], kind === 'back');
    await quiet();
  };
  window.selectNothing = () => {
    host().std.selection.clear();
    return quiet();
  };
  window.pluginSelects = () => {
    selectByPlugin();
    return quiet();
  };
  const selectByPlugin = () => {
    ctx.selection.set({
      workspace: 'notes',
      doc: name,
      id: blocks[name][1],
      offset: from,
      length: to - from,
    });
  };

  /** A paste that a plugin still thinks about. */
  window.startPaste = () => {
    const { promise, resolve } = Promise.withResolvers();
    const token = ctx.editor.onTransfer(
      {
        types: ['text/plain'],
        flavours: ['affine:paragraph', 'affine:table', 'affine:database'],
        multiple: true,
      },
      () => promise
    );
    const data = new DataTransfer();
    data.setData('text/plain', 'PASTE');
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    Object.defineProperty(event, 'clipboardData', { value: data });
    const { activeElement } = document;
    const caret = getSelection().focusNode?.parentElement;
    (activeElement.contains(caret) ? caret : activeElement).dispatchEvent(
      event
    );
    token.dispose();
    window.pasting = resolve;
  };

  customElements.define(
    'shadow-form',
    class extends HTMLElement {
      constructor() {
        super();
        this.attachShadow({ mode: 'open' }).innerHTML = '<textarea></textarea>';
      }
    }
  );
  let control;
  window.openSurface = async (place, kind) => {
    window.before = document.activeElement;
    const el = document.createElement(
      { field: 'input', shadow: 'shadow-form', frame: 'iframe' }[kind] ??
        'button'
    );
    if (kind === 'button') {
      el.textContent = 'Press';
      el.onclick = () => window.presses++;
    }
    const loaded =
      kind === 'frame' && new Promise(resolve => (el.onload = resolve));
    if (kind === 'frame') el.srcdoc = '<!doctype html><input>';
    if (place === 'sidebar') {
      window.surface = document.createElement('aside');
      surface.append(el);
      document.body.append(surface);
    } else {
      window.panel = ctx.ui.openPanel(
        'Panel',
        body => {
          body.append(el);
          return { dispose() {} };
        },
        { presentation: place }
      );
    }
    await loaded;
    control =
      kind === 'shadow'
        ? el.shadowRoot.querySelector('textarea')
        : kind === 'frame'
          ? el.contentDocument.querySelector('input')
          : el;
    if (kind === 'frame') el.contentWindow.focus();
    control.focus();
    await quiet();
  };
  window.leave = async () => {
    window.before = document.activeElement;
    control = undefined;
    document.activeElement.blur();
    await quiet();
  };
  /** What a page hears when the user goes to another tab. */
  const switchTab = isBack => {
    const { activeElement } = document;
    const [name, bubbling] = isBack
      ? ['focus', 'focusin']
      : ['blur', 'focusout'];
    if (isBack) window.dispatchEvent(new FocusEvent(name));
    activeElement.dispatchEvent(new FocusEvent(name, { composed: true }));
    activeElement.dispatchEvent(
      new FocusEvent(bubbling, { bubbles: true, composed: true })
    );
    if (!isBack) window.dispatchEvent(new FocusEvent(name));
  };
  let isAway = false;
  window.goAway = async () => {
    control = undefined;
    isAway = true;
    switchTab(false);
    await quiet();
  };
  window.goBack = async () => {
    if (isAway) {
      isAway = false;
      switchTab(true);
    } else if (window.panel) {
      panel.dispose();
    } else {
      // As the browser does it with Tab.
      window.surface?.remove();
      if (!app.contains(document.activeElement)) {
        before.focus({ preventScroll: true });
      }
      // A cell of a database goes away when something else is selected.
      if (!app.contains(document.activeElement)) {
        host().focus({ preventScroll: true });
      }
    }
    await quiet();
  };

  const copyLine = (blocks, id, text) => {
    const copy = blocks.get(id).clone();
    const created = `new${count}`;
    blocks.set(created, copy);
    copy.set('sys:id', created);
    const yText = copy.get('prop:text');
    yText.delete(0, yText.length);
    yText.insert(0, text);
    return created;
  };
  const kidsOf = blocks =>
    blocks.get(window.blocks[name].note).get('sys:children');
  const drop = (blocks, id) => {
    const parent = [...blocks.values()].find(block =>
      block.get('sys:children').toArray().includes(id)
    );
    const kids = parent.get('sys:children');
    kids.delete(kids.toArray().indexOf(id), 1);
    blocks.delete(id);
  };
  const edits = {
    other: blocks =>
      blocks.get(window.blocks[name][3]).get('prop:text').insert(0, 'NEW '),
    before: (_, text) => text.insert(0, 'NEW '),
    at: (_, text) => text.insert(at, 'NEW'),
    behind: (_, text) => text.insert(to, 'ING'),
    after: (_, text) => text.insert(text.length, ' END'),
    replace: (_, text) => {
      text.insert(from, 'B');
      text.delete(from + 1, to - from);
    },
    remove: (blocks, _, own) => drop(blocks, own),
    'split-before': (blocks, text, own) => split(blocks, text, own, from),
    'split-after': (blocks, text, own) => split(blocks, text, own, to + 1),
    merge: (blocks, text, own) => {
      const above = blocks.get(window.blocks[name][0]).get('prop:text');
      const moved = text.toString();
      drop(blocks, own);
      above.insert(above.length, moved);
    },
    join: (blocks, text) => {
      const below = window.blocks[name][2];
      const moved = blocks.get(below).get('prop:text').toString();
      drop(blocks, below);
      text.insert(text.length, moved);
    },
  };
  const split = (blocks, text, own, index) => {
    const rest = text.toString().slice(index);
    text.delete(index, text.length - index);
    const created = copyLine(blocks, own, rest);
    const kids = kidsOf(blocks);
    kids.insert(kids.toArray().indexOf(own) + 1, [created]);
  };
  window.change = async (who, what, home, inCell, { now, returns }) => {
    if (now) selectByPlugin();
    const changed = makeChange(who, what, home, inCell);
    if (returns) goBack();
    await changed;
    await quiet();
  };
  const makeChange = async (who, what, home, inCell) => {
    const edit = blocks => {
      const { [name]: ids } = window.blocks;
      const own = inCell ? (ids.table ?? ids.row ?? ids.title) : ids[1];
      const text = inCell ? yCell(blocks) : blocks.get(own).get('prop:text');
      edits[what](blocks, text, own);
    };
    if (who === 'late-paste') {
      pasting();
      await quiet(40);
    } else if (who === 'redraw') {
      rootOf(inCell ? home : 1).inlineEditor.render();
    } else if (who === 'plugin') {
      doc.transact(() => edit(store().spaceDoc.getMap('blocks')));
    } else {
      remote(name, 0, first => edit(first.parent));
    }
  };

  window.look = () => {
    const { selection, store } = host().std;
    const texts = [];
    const ids = [];
    for (const { id, flavour, text, children, props } of store.getModelById(
      blocks[name].note
    ).children) {
      if (flavour === 'affine:table') {
        texts.push(props.cells['r:c'].text.toString());
      } else if (flavour === 'affine:database') {
        texts.push(...children.map(child => child.text.toString()));
      } else {
        texts.push(text?.toString() ?? flavour);
      }
      ids.push(id);
    }
    if (blocks[name].title) {
      texts.push(store.root.props.title.toString());
      ids.push('title');
    }
    const point = (id, index) => [ids.indexOf(id), index];
    const shown = selection.value.find(({ type }) => type === 'text');
    const block = selection.value.find(({ type }) => type === 'block');
    let selected = null;
    if (shown) {
      const { from, to, reverse } = shown;
      selected = withDirection(
        point(from.blockId, from.index),
        to
          ? point(to.blockId, to.index + to.length)
          : point(from.blockId, from.index + from.length),
        reverse
      );
    } else if (block) {
      selected = { block: ids.indexOf(block.blockId) };
    }
    // AFFiNE forgets a deleted block later.
    if (selected?.block === -1) selected = null;
    const cell = ['table', 'database', 'title']
      .map(kind => [kind, cellRoot(kind)?.inlineEditor])
      .find(([, inline]) => inline);
    const native = getSelection().rangeCount && getSelection().getRangeAt(0);
    // The page's own selection, where the next key goes.
    let page = null;
    if (native && app.contains(native.startContainer)) {
      const pointOf = (node, offset) => {
        const root = (node.nodeType === 1 ? node : node.parentElement).closest(
          '[data-v-root]'
        );
        if (!root) return null;
        const range = document.createRange();
        range.setStart(node, offset);
        const index = root.inlineEditor.toInlineRange(range)?.index;
        const id = root.closest('doc-title')
          ? 'title'
          : root.closest('affine-paragraph')?.dataset.blockId;
        return [id ? ids.indexOf(id) : ids.length - 1, index];
      };
      const { focusNode, focusOffset } = getSelection();
      page = withDirection(
        pointOf(native.startContainer, native.startOffset),
        pointOf(native.endContainer, native.endOffset),
        focusNode === native.startContainer &&
          focusOffset === native.startOffset
      );
    }
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (active?.matches('iframe'))
      active = active.contentDocument.activeElement;
    return {
      texts,
      selected,
      page,
      cellRange: cell?.[1].getInlineRange() ?? null,
      focus:
        active === control
          ? 'control'
          : active === document.body
            ? 'nothing'
            : app.contains(active) || active?.contains(host())
              ? 'editor'
              : (active?.outerHTML.slice(0, 60) ?? 'none'),
      value: control?.value,
      presses,
    };
  };
}

const sameSelection = (a, b) =>
  JSON.stringify(a?.from ? [a.from, a.to, a.back] : (a?.block ?? null)) ===
  JSON.stringify(b?.from ? [b.from, b.to, b.back] : (b?.block ?? null));

/** Null, or what is wrong. */
async function run(page, row, slower = 0) {
  const [selection, focus, change, next] = row;
  const [home, kind] = selection.split(':');
  const inCell = home !== 'line' && !isPluginSelection(selection);
  const model = expected(row);
  const quiet = () => page.evaluate(ms => window.quiet(ms), slower);
  const look = () => page.evaluate(() => look());
  await page.evaluate(() => cleanUp());
  // The window has the focus, and not a frame of the last combination.
  await page.mouse.click(2, 2);
  await page.evaluate(([home, kind]) => setUp(home, kind), [home, kind]);
  if (home !== 'line') {
    const [x, y] = await page.evaluate(home => boxOfCell(home), home);
    await page.mouse.click(x, y);
    await quiet();
    if (home === 'database') {
      await page.mouse.dblclick(x, y);
      await quiet();
    }
    await page.evaluate(
      ([home, kind]) => selectInCell(home, kind),
      [home, kind]
    );
  } else if (kind === 'block') {
    await page.keyboard.press('Escape');
    await quiet();
  } else if (kind === 'none') {
    await page.evaluate(() => selectNothing());
  }
  if (change === 'late-paste') {
    await page.evaluate(() => startPaste());
  }
  const [place, control] = focus.split(':');
  if (focus === 'nothing') {
    await page.evaluate(() => leave());
  } else if (focus === 'away') {
    await page.evaluate(() => goAway());
  } else if (focus !== 'editor') {
    await page.evaluate(
      ([place, kind]) => openSurface(place, kind),
      [place, control]
    );
  }
  const isNow = kind === 'plugin-now';
  if (isPluginSelection(selection) && !isNow) {
    await page.evaluate(() => pluginSelects());
  }
  await quiet();
  const start = await look();
  assert.ok(
    inCell || isNow || sameSelection(start.selected, model.start.selected),
    `cannot select: ${JSON.stringify(start)}`
  );

  // AFFiNE draws the cell of a deleted row a little longer.
  const isCellGone = inCell && change.endsWith(':remove');
  const isNothing = start.focus === 'nothing';
  const returnsNow = next.startsWith('return-now');
  const wrong = [];
  let changed;
  const finishRow = after =>
    wrong.length ? { wrong, start, changed, after } : null;
  if (change === 'user:type') {
    await page.keyboard.type('!');
  } else {
    await page.evaluate(
      args => window.change(...args),
      [
        ...change.split(':').concat(undefined).slice(0, 2),
        home,
        inCell,
        { now: isNow, returns: returnsNow },
      ]
    );
  }
  await quiet();
  changed = await look();
  const compare = (when, what, actual, wanted) => {
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
      wrong.push({ when, what, actual, wanted });
    }
  };
  compare('changed', 'texts', changed.texts, model.changed.texts);
  // If nothing has the focus, AFFiNE's editor keeps the keys, and it may take
  // the focus back when it draws its text. The focus also goes with a cell.
  if (!isNothing && !isCellGone && !returnsNow) {
    compare('changed', 'focus', changed.focus, start.focus);
  }
  // Without a selection, the browser puts a caret somewhere when the user
  // returns with Tab, a cell still has the caret of the user, and the editor may
  // not have noticed at all that a plugin selected something else.
  const isAnywhere =
    !model.changed.selected &&
    (home !== 'line' || isNow || !['dialog', 'popover'].includes(place));
  if (
    !inCell &&
    !((returnsNow || isNow) && isAnywhere) &&
    !sameSelection(changed.selected, model.changed.selected)
  ) {
    wrong.push({
      when: 'changed',
      what: 'selected',
      actual: changed.selected,
      wanted: model.changed.selected,
    });
  }
  if (
    (focus === 'editor' || (focus === 'away' && !returnsNow)) &&
    !isCellGone &&
    !(isNow && isAnywhere) &&
    !model.changed.selected?.block &&
    !sameSelection(changed.page, model.changed.selected)
  ) {
    wrong.push({
      when: 'changed',
      what: 'page',
      actual: changed.page,
      wanted: model.changed.selected,
    });
  }

  if (model.returns) {
    if (!returnsNow) {
      await page.evaluate(() => goBack());
    }
    await quiet();
    const back = await look();
    compare('returned', 'texts', back.texts, model.changed.texts);
    if (model.changed.selected) {
      compare('returned', 'focus', back.focus, 'editor');
    }
    if (isAnywhere) {
      return finishRow();
    }
    if (isCellGone) {
      // See above.
    } else if (
      (!inCell && !sameSelection(back.selected, model.changed.selected)) ||
      (!model.changed.selected?.block &&
        !sameSelection(back.page, model.changed.selected))
    ) {
      wrong.push({
        when: 'returned',
        what: 'selected',
        actual: [back.selected, back.page],
        wanted: model.changed.selected,
      });
    }
  }
  const { key } = model;
  if (
    isCellGone ||
    (isNow && isAnywhere) ||
    // Where a line was removed, browsers look for a caret in the lines around.
    (key === 'extend' && !model.changed.selected)
  ) {
    return finishRow();
  }
  if (key === 'type') {
    await page.keyboard.type('!');
  } else if (key === 'extend') {
    await page.keyboard.press('Shift+ArrowLeft');
    await quiet();
    await page.keyboard.press('Backspace');
  } else {
    await page.keyboard.press(key === 'undo' ? `${mod}+z` : key);
  }
  await quiet();
  const after = await look();
  const inEditor = model.returns || changed.focus === 'editor';
  const { texts } = model.changed;
  // Without the focus, the editor only gets the keys that are shortcuts. It keeps
  // them even if a control outside gets the focus then.
  const hadNothing = isNothing || selection === 'line:none';
  const isIgnored =
    hadNothing &&
    (!inEditor || inCell) &&
    JSON.stringify(after.texts) === JSON.stringify(texts);
  const acts = inEditor || (hadNothing && (isNothing || key === 'undo'));
  if (!isIgnored) {
    compare('key', 'texts', after.texts, acts ? model.pressed : texts);
  }
  if (!acts) {
    compare('key', 'focus', after.focus, start.focus);
    if (control === 'button') {
      compare('key', 'presses', after.presses, key === 'Enter' ? 1 : 0);
    } else if (control && key === 'type') {
      compare('key', 'value', after.value, '!');
    }
  }
  return finishRow(after);
}

let rows = isFull || single ? all : pairs(all);
if (single) {
  rows = rows.filter(row => row.join(' ').includes(single));
}
const [part, parts] = (process.env.BA_SHARD ?? '1/1').split('/').map(Number);
rows = rows.filter((_, i) => i % parts === part - 1);
console.log(`${rows.length} of ${all.length} combinations`);

const failed = [];
let done = 0;
const queue = rows.entries();
const count = Math.min(rows.length, Number(process.env.BA_PAGES ?? 10));
const start = async page => {
  // Many pages load at the same time.
  page.setDefaultTimeout(30_000);
  await page.goto('http://localhost/');
  await page.waitForFunction(() => window.ready);
  await page.evaluate(async () => {
    addNote('first');
    activate('first');
    await start();
  });
  await page.evaluate(install, {
    target,
    at,
    from,
    to,
    withDirection: String(withDirection),
  });
};
const attempt = (page, row, slower) =>
  run(page, row, slower).catch(error => ({
    wrong: [{ error: String(error) }],
  }));
await Promise.all(
  Array.from({ length: count }, async (_, i) => {
    // Loading all pages at once takes too long.
    await new Promise(resolve => setTimeout(resolve, i * 1000));
    await check(
      `the caret and the focus follow the rule, part ${i + 1}`,
      async page => {
        let used = 0;
        let mine = 0;
        await start(page);
        for (const [, row] of queue) {
          // Old notes stay in memory.
          if (used++ === 60) {
            await start(page);
            used = 1;
          }
          let result = await attempt(page, row, 0);
          if (result) {
            await start(page);
            used = 0;
            const again = await attempt(page, row, 100);
            if (!again) {
              console.log(
                'only passed slowly',
                row.join(' '),
                JSON.stringify(result.wrong[0])
              );
            }
            result = again;
          }
          done++;
          if (result) {
            mine++;
            failed.push({ row, ...result });
            if (failed.length <= 40) {
              console.log('wrong', row.join(' '), JSON.stringify(result.wrong));
            }
          }
          if (done % 500 === 0) {
            console.log(`${done} done, ${failed.length} wrong`);
          }
        }
        assert.equal(mine, 0, `${mine} combinations are wrong`);
      }
    );
  })
);
if (process.env.BA_LOG) {
  writeFileSync(process.env.BA_LOG, JSON.stringify(failed));
}
console.log(`${done - failed.length} of ${done} combinations are right`);
await finish();
