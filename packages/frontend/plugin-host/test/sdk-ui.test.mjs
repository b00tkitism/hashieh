import assert from 'node:assert/strict';
import { test } from 'node:test';

import { uiFixture } from './ui-fixture.mjs';

test('menu, toolbar and search share keyboard navigation without dismissing the containing panel', async t => {
  const { window, document, ui, dispose, lifetime } = await uiFixture();
  t.after(dispose);
  const calls = [];
  const actions = ['Open', 'Skip', 'Save'].map(label => ({
    label,
    disabled: label === 'Skip',
    detail: label === 'Save' ? 'ذخیره' : undefined,
    onClick: () => calls.push(label),
  }));
  const controls = ui.controls;
  const menu = controls.menu('Actions', actions);
  const bar = controls.toolbar('Tools', actions);
  const picker = controls.searchableList('Find', actions, 'Nothing found');
  const layout = controls.layout([menu, bar, picker], { minColumnWidth: 160 });
  const panel = ui.openPanel('Demo', body => {
    body.append(layout);
    return { dispose() {} };
  });
  const key = (node, key, extra = {}) =>
    node.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...extra,
      })
    );
  const first = bar.querySelector('button');
  first.focus();
  key(first, 'ArrowRight');
  assert.equal(document.activeElement, bar.lastElementChild);
  const baseline = lifetime.subscriptions.length;
  key(menu, 'ArrowDown');
  const list = document.getElementById(menu.getAttribute('aria-controls'));
  assert.equal(document.activeElement, list.firstElementChild);
  key(document.activeElement, 'ArrowUp');
  assert.equal(document.activeElement, list.lastElementChild);
  key(document.activeElement, 'Escape');
  assert.equal(document.activeElement, menu);
  assert(!panel.signal.aborted);
  assert(!list.isConnected);
  assert.equal(lifetime.subscriptions.length, baseline);
  menu.click();
  document.activeElement.click();
  assert.deepEqual(calls, ['Open']);
  const input = picker.querySelector('input');
  input.value = 'ذخیره';
  input.dispatchEvent(new window.Event('input'));
  key(input, 'Enter', { isComposing: true });
  assert.deepEqual(calls, ['Open']);
  key(input, 'Enter');
  assert.deepEqual(calls, ['Open', 'Save']);
  input.value = 'missing';
  input.dispatchEvent(new window.Event('input'));
  assert.equal(
    picker.querySelector('[role=status]').textContent,
    'Nothing found'
  );
  assert(!input.hasAttribute('aria-activedescendant'));
  key(input, 'Escape');
  assert(!panel.signal.aborted);
  assert.equal(input.value, '');
  assert.throws(() => controls.layout([], { minColumnWidth: NaN }), /width/);
  menu.click();
  lifetime.dispose();
  assert(!document.querySelector('[role=menu]'));
  first.click();
  assert.deepEqual(calls, ['Open', 'Save']);
});

test('panel shortcuts, nested dismissals and pointer events stay inside the active panel', async t => {
  const { window, document, ui, dispose } = await uiFixture();
  t.after(dispose);
  let disposed = 0;
  const mount = () => ({ dispose: () => disposed++ });
  const first = ui.openPanel('Preview', mount);
  let field;
  const second = ui.openPanel(
    'Note',
    (body, panel) => {
      panel.setTitle('Edit');
      field = ui.controls.textarea('Note', 'سلام');
      field.autofocus = true;
      body.append(
        ui.controls.button('Save', { kind: 'primary', submit: true }),
        field
      );
      return mount();
    },
    { sheet: true }
  );
  const modal = document.querySelector('dialog.affine-ext-sheet');
  assert.equal(modal.getAttribute('aria-label'), 'Edit');
  second.focus();
  assert(
    document.activeElement === field,
    `Focused ${document.activeElement?.tagName} instead of the note`
  );
  assert.equal(field.dir, 'auto');
  assert.equal(field.value, 'سلام');
  let leaks = 0;
  for (const kind of ['pointerdown', 'keydown']) {
    document.addEventListener(kind, () => leaks++);
  }
  field.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  const escape = () =>
    field.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
    );
  const off = second.onKeyDown(e => e.preventDefault());
  escape();
  assert(modal.open);
  off.dispose();
  escape();
  assert(!modal.open);
  assert(!first.signal.aborted);
  assert.equal(leaks, 0);
  second.dispose();
  assert(second.signal.aborted);
  assert.equal(disposed, 1);
  assert(ui.dismiss(document.querySelector('dialog h3')));
  first.dispose();
  assert(!ui.dismiss(document.body));
  assert.equal(disposed, 2);
  const ended = ui.openPanel('Immediate', (_, panel) => {
    panel.close();
    return mount();
  });
  assert(ended.signal.aborted);
  assert.equal(disposed, 3);
  assert(!document.querySelector('dialog'));
});

test('composition and repeated Escape cannot trigger shortcuts or native panel dismissal', async t => {
  const { window, document, ui, dispose } = await uiFixture();
  t.after(dispose);
  const panel = ui.openPanel('Input', () => ({ dispose() {} }));
  const modal = document.querySelector('dialog');
  const shortcuts = [];
  panel.onKeyDown(e => shortcuts.push(e.key));
  const send = (key, options = {}) =>
    modal.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      })
    );
  assert.equal(send('Enter', { isComposing: true }), true);
  assert.equal(send('Escape', { isComposing: true }), false);
  assert.equal(send('Escape', { repeat: true }), false);
  assert.deepEqual(shortcuts, []);
  assert(modal.open);
  assert.equal(send('Escape'), false);
  assert.deepEqual(shortcuts, ['Escape']);
  assert(!modal.open);
});

test('appearance follows the application, removes observers and suppresses disposed actions', async t => {
  const { document, ui, lifetime, dispose } = await uiFixture();
  t.after(dispose);
  const root = document.documentElement;
  root.dataset.theme = 'light';
  const changes = [];
  const sub = ui.onAppearanceChange(value => changes.push(value));
  root.dataset.theme = 'dark';
  root.lang = 'fa';
  root.style.direction = 'rtl';
  await new Promise(setImmediate);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].theme, 'dark');
  assert.equal(changes[0].locale, 'fa');
  assert.equal(changes[0].direction, 'rtl');
  sub.dispose();
  root.lang = 'en';
  await new Promise(setImmediate);
  assert.equal(changes.length, 1);
  const input = ui.controls.field('Find', { type: 'search', value: 'test' });
  assert.equal(input.getAttribute('aria-label'), 'Find');
  assert.equal(input.type, 'search');
  let clicks = 0;
  const button = ui.controls.button('Save', { onClick: () => clicks++ });
  button.click();
  lifetime.dispose();
  button.click();
  assert.equal(clicks, 1);
  assert.throws(ui.appearance, /disposed/);
});

test('native export uses the original bytes and sanitized name, propagates errors and checks disposal', async t => {
  const calls = [];
  const pending = Promise.withResolvers();
  const { files, lifetime, dispose } = await uiFixture(async (...args) => {
    calls.push(args);
    if (calls.length === 2) {
      throw new Error('Disk full');
    }
    if (calls.length === 3) {
      await pending.promise;
    }
  });
  t.after(dispose);
  const blob = new Blob(['東京'], { type: 'application/json' });
  await assert.rejects(files.save('..', blob), /file name/);
  await files.save('a/b.excalidraw', blob);
  assert.deepEqual(calls, [[blob, 'a_b.excalidraw', lifetime.signal]]);
  assert.equal(calls[0][0], blob);
  await assert.rejects(files.save('full.json', blob), /Disk full/);
  const last = files.save('pending.json', blob);
  lifetime.dispose();
  assert.equal(calls[2][2].aborted, true);
  pending.resolve();
  await assert.rejects(last, /disposed/);
  await assert.rejects(files.save('stale.json', blob), /disposed/);
  assert.equal(calls.length, 3);
});

test('browser download starts within the gesture and cleans up a failed click', async t => {
  const { document, files, lifetime, dispose } = await uiFixture();
  t.after(dispose);
  const create = document.createElement.bind(document);
  let clicked;
  document.createElement = name => {
    const el = create(name);
    el.click = () => {
      clicked = el.download;
      throw new Error('Download rejected');
    };
    return el;
  };
  const result = files.save('a/b.txt', new Blob(['test']));
  assert.equal(clicked, 'a_b.txt');
  await assert.rejects(result, /Download rejected/);
  assert.equal(lifetime.subscriptions.length, 0);
});

test('file chooser cancellation cleans up; unsupported sharing and revoked clipboard reads are explicit', async t => {
  const { document, navigator, files, clipboard, lifetime, dispose } =
    await uiFixture();
  t.after(dispose);
  const pick = files.pick({ accept: ['.png', '.json'], multiple: true });
  const input = document.querySelector('input[type=file]');
  assert.equal(input.accept, '.png,.json');
  assert(input.multiple);
  input.oncancel();
  assert.deepEqual(await pick, []);
  const controller = new AbortController();
  const aborted = files.pick({ signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert(!document.querySelector('input'));
  const blob = new Blob(['x'], { type: 'text/plain' });
  await assert.rejects(files.save('..', blob), /file name/);
  assert.equal(await files.share('one.txt', blob), 'unsupported');
  navigator.canShare = () => true;
  navigator.share = async ({ files }) => {
    assert.equal(files[0].name, 'a_b.txt');
    assert.equal(await files[0].text(), 'x');
  };
  assert.equal(await files.share('a/b.txt', blob), 'shared');
  navigator.share = async () => {
    throw new DOMException('Cancel', 'AbortError');
  };
  assert.equal(await files.share('cancel.txt', blob), 'cancelled');
  await assert.rejects(clipboard.writeText('hello'), /unavailable/);
  const pending = Promise.withResolvers();
  navigator.clipboard = { readText: () => pending.promise };
  const read = clipboard.readText();
  const last = files.pick();
  lifetime.dispose();
  pending.resolve('stale');
  await assert.rejects(read, /disposed/);
  await assert.rejects(last, { name: 'AbortError' });
  assert(!document.querySelector('input'));
});
