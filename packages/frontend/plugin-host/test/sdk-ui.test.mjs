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

test('a picker returns the value of the chosen item and leaves its label alone', async t => {
  const { document, ui, dispose } = await uiFixture();
  t.after(dispose);
  const buttons = () => [...document.querySelectorAll('.ext-options button')];
  const same = ui.quickPick(
    [
      { label: 'Ideas', value: 1, disabled: true },
      { label: 'Ideas', value: 2 },
      { label: 'Plan · draft', detail: 'Today', value: { id: 3 } },
    ],
    { title: 'Note' }
  );
  assert.equal(document.querySelector('dialog h3').textContent, 'Note');
  assert.equal(buttons()[2].firstChild.textContent, 'Plan · draft');
  assert.equal(buttons()[2].querySelector('small').textContent, 'Today');
  buttons()[0].click();
  assert(document.querySelector('dialog'));
  buttons()[1].click();
  assert.equal(await same, 2);

  // Plain strings keep their short form for a detail.
  const plain = ui.quickPick(['Ideas · Block 1', 'Ideas · Block 2']);
  assert.equal(buttons()[1].querySelector('small').textContent, 'Block 2');
  assert.equal(buttons()[1].getAttribute('aria-label'), 'Ideas · Block 2');
  buttons()[1].click();
  assert.equal(await plain, 'Ideas · Block 2');

  const controller = new AbortController();
  const aborted = ui.quickPick(['One'], { signal: controller.signal });
  controller.abort();
  assert.equal(await aborted, undefined);
  assert(!document.querySelector('dialog'));
  await assert.rejects(ui.quickPick([{ value: 1 }]), { code: 'invalid' });
  assert(!document.querySelector('dialog'));
});

test('ten thousand choices render one page at a time and can all be found', async t => {
  const { window, document, ui, dispose } = await uiFixture();
  t.after(dispose);
  const items = Array.from({ length: 10_000 }, (_, i) => ({
    label: `Note ${i}`,
    value: i,
  }));
  const picked = ui.quickPick(items);
  const dialog = document.querySelector('dialog');
  const search = dialog.querySelector('input');
  const size = () => dialog.querySelectorAll('*').length;
  const buttons = () => [...dialog.querySelectorAll('.ext-options button')];
  assert(size() < 500, `${size()} elements`);
  assert.match(buttons().at(-1).textContent, /100 \/ 10,000/);
  buttons().at(-1).click();
  assert.equal(buttons().length, 201);
  assert.equal(document.activeElement.textContent, 'Note 100');
  search.value = 'note 9999';
  search.oninput();
  assert.equal(buttons().length, 1);
  buttons()[0].click();
  assert.equal(await picked, 9999);

  let ran;
  const list = ui.controls.searchableList(
    'Find',
    items.map(item => ({
      label: item.label,
      onClick: () => (ran = item.value),
    })),
    'Nothing'
  );
  document.body.append(list);
  const options = () => list.querySelectorAll('[role=option]').length;
  assert(options() <= 100, `${options()} options`);
  const input = list.querySelector('input');
  const key = key =>
    input.dispatchEvent(
      new window.KeyboardEvent('keydown', { key, bubbles: true })
    );
  assert.match(list.querySelector('[role=status]').textContent, /10,000/);
  // Moving past the last one shown reveals the next page.
  for (let i = 0; i < 100; i++) {
    key('ArrowDown');
  }
  key('Enter');
  assert.equal(ran, 100);
  assert(options() <= 200);
  input.value = 'note 9998';
  input.oninput();
  key('Enter');
  assert.equal(ran, 9998);
});

test('a picker that searches drops stale answers, reports errors and stops when closed', async t => {
  const { document, ui, dispose } = await uiFixture();
  t.after(dispose);
  t.mock.method(console, 'error', () => {});
  const calls = [];
  const picked = ui.quickPick(
    (query, signal) => {
      const answer = Promise.withResolvers();
      calls.push({ query, signal, ...answer });
      return answer.promise;
    },
    { placeholder: 'Search notes' }
  );
  const dialog = document.querySelector('dialog');
  const search = dialog.querySelector('input');
  const labels = () =>
    [...dialog.querySelectorAll('.ext-options button')].map(
      button => button.textContent
    );
  const type = async value => {
    search.value = value;
    search.oninput();
    await new Promise(done => setTimeout(done, 200));
  };
  const enter = () =>
    search.onkeydown({ key: 'Enter', preventDefault() {}, isComposing: false });
  assert.equal(search.getAttribute('aria-label'), 'Search notes');
  assert.equal(calls[0].query, '');
  calls[0].resolve([{ label: 'Recent', value: 0 }]);
  await new Promise(setImmediate);
  assert.deepEqual(labels(), ['Recent']);
  search.value = 'a';
  search.oninput();
  // The list still answers the previous query.
  enter();
  assert(dialog.isConnected);
  await type('ab');
  assert.deepEqual(
    calls.map(call => call.query),
    ['', 'ab']
  );
  await type('abc');
  assert(calls[1].signal.aborted);
  calls[1].resolve([{ label: 'Stale', value: 1 }]);
  calls[2].reject(new Error('Server unavailable'));
  await new Promise(setImmediate);
  assert.deepEqual(labels(), []);
  const status = dialog.querySelector('[role=status]');
  assert.match(status.textContent, /Server unavailable/);
  status.querySelector('button').click();
  calls[3].resolve([{ label: 'Found', value: 3 }]);
  await new Promise(setImmediate);
  assert.deepEqual(labels(), ['Found']);
  await type('abcd');
  document.querySelector('.ext-close').click();
  assert.equal(await picked, undefined);
  assert(calls[4].signal.aborted);
});

test('a question resolves for every way of ending it and names its buttons', async t => {
  const { window, document, ui, lifetime, dispose } = await uiFixture();
  t.after(dispose);
  const dialog = () => document.querySelector('dialog');
  const footer = () => [...dialog().querySelectorAll('.ext-footer button')];
  const plain = ui.confirm('Delete this?\nIt cannot be undone.');
  assert.equal(dialog().getAttribute('role'), 'alertdialog');
  assert.equal(dialog().getAttribute('aria-label'), 'Delete this?');
  assert.equal(
    document.getElementById(dialog().getAttribute('aria-describedby'))
      .textContent,
    'It cannot be undone.'
  );
  assert(footer()[1].autofocus);
  footer()[1].click();
  assert.equal(await plain, true);

  const danger = ui.confirm({
    title: 'Delete?',
    confirmLabel: 'Delete',
    cancelLabel: 'Keep',
    danger: true,
  });
  assert.deepEqual(
    footer().map(button => [button.textContent, !!button.autofocus]),
    [
      ['Keep', true],
      ['Delete', false],
    ]
  );
  dialog().dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
  );
  assert.equal(await danger, false);
  const back = ui.confirm('Back?');
  dialog().dispatchEvent(new window.Event('cancel', { cancelable: true }));
  assert.equal(await back, false);
  const controller = new AbortController();
  const aborted = ui.confirm({ title: 'Stop?', signal: controller.signal });
  controller.abort();
  assert.equal(await aborted, false);
  await assert.rejects(ui.confirm({ title: ' ' }), { code: 'invalid' });
  const last = ui.confirm('Last?');
  lifetime.dispose();
  assert.equal(await last, false);
  assert(!dialog());
});

test('closing asks each callback once, survives a broken one and never holds up the plugin', async t => {
  const { window, document, ui, lifetime, dispose } = await uiFixture();
  t.after(dispose);
  const errors = t.mock.method(console, 'error', () => {});
  const mount = () => ({ dispose() {} });
  const tick = () => new Promise(setImmediate);
  const close = () =>
    [...document.querySelectorAll('.ext-close')].at(-1).click();
  const panel = ui.openPanel('Draft', mount);
  const asked = [];
  let answer = Promise.withResolvers();
  const first = panel.onBeforeClose(reason => {
    asked.push(reason);
    return answer.promise;
  });
  // The cancel event of a file field inside must not close the panel.
  const field = document.createElement('input');
  document.querySelector('.ext-content').append(field);
  field.dispatchEvent(
    new window.Event('cancel', { bubbles: true, cancelable: true })
  );
  assert.deepEqual(asked, []);
  close();
  close();
  assert.deepEqual(asked, ['button']);
  answer.resolve(false);
  await tick();
  assert(!panel.signal.aborted);
  answer = Promise.withResolvers();
  // A second callback still decides after the first one agreed.
  const second = panel.onBeforeClose(() => false);
  close();
  answer.resolve(true);
  await tick();
  assert.equal(asked.length, 2);
  assert(!panel.signal.aborted);
  second.dispose();
  panel.close();
  assert(panel.signal.aborted);

  const broken = ui.openPanel('Broken', mount);
  broken.onBeforeClose(() => {
    throw new Error('Oops');
  });
  broken.onBeforeClose(async () => {
    throw new Error('Oops');
  });
  close();
  await tick();
  assert(broken.signal.aborted);
  assert.equal(errors.mock.callCount(), 2);

  const released = ui.openPanel('Released', mount);
  released.onBeforeClose(() => false).dispose();
  close();
  assert(released.signal.aborted);

  const held = ui.openPanel('Held', mount);
  const late = Promise.withResolvers();
  held.onBeforeClose(() => late.promise);
  close();
  lifetime.dispose();
  assert(held.signal.aborted);
  late.resolve(true);
  await tick();
  assert(!document.querySelector('dialog'));
  first.dispose();
});

test('a notification keeps its time, replaces its text and leaves with its plugin', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { document, ui, lifetime, dispose } = await uiFixture();
  t.after(dispose);
  const toasts = () =>
    [...document.querySelectorAll('.ext-toast')].map(
      toast => toast.querySelector('.ext-toast-text').textContent
    );
  const held = lifetime.subscriptions.length;
  ui.notify('Saved');
  ui.notify('Failed', { kind: 'error' });
  const progress = ui.notify('Importing 1', { durationMs: null });
  assert.deepEqual(toasts(), ['Saved', 'Failed', 'Importing 1']);
  t.mock.timers.tick(100);
  assert.equal(document.querySelector('[role=alert]').textContent, 'Failed');
  assert.equal(document.querySelectorAll('[role=status] > *').length, 2);
  t.mock.timers.tick(5950);
  assert.deepEqual(toasts(), ['Failed', 'Importing 1']);
  t.mock.timers.tick(60_000);
  assert.deepEqual(toasts(), ['Importing 1']);
  progress.update('Importing 2');
  t.mock.timers.tick(60_000);
  assert.deepEqual(toasts(), ['Importing 2']);
  let undone = 0;
  progress.update('Imported', {
    kind: 'success',
    action: { label: 'Undo', run: () => undone++ },
  });
  t.mock.timers.tick(6000);
  assert.deepEqual(toasts(), ['Imported']);
  document.querySelector('.ext-toast-action').click();
  assert.equal(undone, 1);
  progress.update('Too late');
  assert.deepEqual(toasts(), []);
  assert.equal(lifetime.subscriptions.length, held);
  t.mock.timers.tick(10_000);
  assert(!document.querySelector('.affine-ext-toasts'));

  for (const options of [
    { kind: 'fatal' },
    { durationMs: 0 },
    { durationMs: NaN },
    { action: { label: '', run() {} } },
  ]) {
    assert.throws(() => ui.notify('x', options), { code: 'invalid' });
  }
  assert.equal(lifetime.subscriptions.length, held);
  ui.notify('Bye');
  lifetime.dispose();
  assert.deepEqual(toasts(), []);
  assert.throws(() => ui.notify('x'), { code: 'disposed' });
});
