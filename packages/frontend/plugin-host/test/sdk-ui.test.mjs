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

// Chromium tells screen readers of no new text in the frame in which the focus
// moves from an option back to the field.
test('screen readers hear what a search found after the focus has moved', async t => {
  const { window, document, ui, dispose } = await uiFixture();
  t.after(dispose);
  const list = ui.controls.searchableList(
    'Find',
    [{ label: 'Open', onClick() {} }],
    'Nothing found'
  );
  document.body.append(list);
  const input = list.querySelector('input');
  const status = list.querySelector('[role=status]');
  const heard = () =>
    [...status.children]
      .filter(el => !el.matches('[aria-hidden=true]'))
      .map(el => el.textContent)
      .join('');
  input.focus();
  const type = value => {
    input.value = value;
    input.dispatchEvent(new window.Event('input'));
  };
  const later = () => new Promise(done => setTimeout(done, 300));
  type('x');
  assert.equal(status.textContent, 'Nothing found');
  assert.equal(heard(), '');
  // Tests and screen readers find the text once.
  assert.equal(list.textContent.split('Nothing found').length, 2);
  await later();
  assert.equal(heard(), 'Nothing found');
  assert.equal(list.textContent.split('Nothing found').length, 2);
  // The same answer to the next letter is no news.
  type('xy');
  assert.equal(heard(), 'Nothing found');
  type('Op');
  await later();
  assert.equal(heard(), '');
  // A match that is back in time leaves nothing to say.
  type('x');
  type('');
  await later();
  assert.equal(heard(), '');

  // Reaching the end of a page loads the next one, and says so as well.
  const many = Array.from({ length: 250 }, (_, i) => ({
    label: `Row ${i}`,
    onClick() {},
  }));
  list.update(many);
  await later();
  assert.equal(heard(), '100 / 250');
  const down = times => {
    for (let i = 0; i < times; i++) {
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'ArrowDown' })
      );
    }
  };
  down(100);
  assert.equal(status.textContent, '200 / 250');
  assert.equal(heard(), '');
  await later();
  assert.equal(heard(), '200 / 250');
  // New data with as many rows changes nothing.
  list.update(many);
  assert.equal(heard(), '200 / 250');
  down(100);
  await later();
  assert.equal(status.textContent, '');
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
  assert.deepEqual(calls, [
    [
      blob,
      'a_b.excalidraw',
      { signal: lifetime.signal, onProgress: undefined },
    ],
  ]);
  assert.equal(calls[0][0], blob);
  await assert.rejects(files.save('full.json', blob), /Disk full/);
  const last = files.save('pending.json', blob);
  lifetime.dispose();
  assert.equal(calls[2][2].signal.aborted, true);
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

test('save tells a saved file from a cancelled or unconfirmed one', async t => {
  let result = { saved: true };
  const native = await uiFixture(async (_blob, _name, { onProgress }) => {
    onProgress?.(0.5);
    return result;
  });
  t.after(native.dispose);
  const blob = new Blob(['backup']);
  const progress = [];
  const onProgress = value => {
    progress.push(value);
    throw new Error('A broken progress bar must not stop the export');
  };
  const log = t.mock.method(console, 'error', () => {});
  assert.equal(await native.files.save('a', blob, { onProgress }), 'saved');
  assert.deepEqual(progress, [0.5]);
  assert.equal(log.mock.callCount(), 1);
  result = { saved: false };
  assert.equal(await native.files.save('a', blob), 'cancelled');
  result = undefined;
  assert.equal(await native.files.save('a', blob), 'started');

  const browser = await uiFixture();
  t.after(browser.dispose);
  assert.equal(await browser.files.save('a.txt', blob), 'started');
});

test('save can be cancelled and reports native failures with a code', async t => {
  const pending = Promise.withResolvers();
  const calls = [];
  const { files, dispose } = await uiFixture((...args) => {
    calls.push(args);
    return pending.promise;
  });
  t.after(dispose);
  const blob = new Blob(['backup']);
  const controller = new AbortController();
  const { signal } = controller;
  const save = files.save('a', blob, { signal });
  controller.abort();
  await assert.rejects(save, { name: 'AbortError' });
  assert(calls[0][2].signal.aborted);
  await assert.rejects(files.save('a', blob, { signal }), {
    name: 'AbortError',
  });
  assert.equal(calls.length, 1);
  const failed = files.save('a', blob);
  pending.reject(new Error('Failed to save the file.'));
  await assert.rejects(failed, {
    name: 'PluginError',
    code: 'unavailable',
    message: 'Failed to save the file.',
  });
  const unreadable = await uiFixture(async () => {
    throw new DOMException('The file is gone', 'NotReadableError');
  });
  t.after(unreadable.dispose);
  await assert.rejects(unreadable.files.save('a', blob), { code: 'stale' });
});

// Stands in for a FileSystemFileHandle. Like a real one, it only replaces the
// file when the stream closes.
function fileHandle(name) {
  const file = { name, text: '', opened: 0, open: 0 };
  file.createWritable = async () => {
    file.opened++;
    assert.equal(file.open++, 0, 'Writes must not overlap');
    let text = '';
    const decoder = new TextDecoder();
    return new WritableStream({
      async write(chunk) {
        await file.gate;
        text += decoder.decode(chunk, { stream: true });
      },
      close() {
        file.open--;
        file.text = text;
      },
      abort() {
        file.open--;
      },
    });
  };
  return file;
}

test('a chosen file is replaced as a whole, in order, until its handle is disposed', async t => {
  const { window, files, lifetime, dispose } = await uiFixture();
  t.after(dispose);
  assert.equal(await files.openForWrite('a.json'), 'unsupported');
  const handle = fileHandle('chosen.json');
  let suggested;
  window.showSaveFilePicker = async options => {
    suggested = options.suggestedName;
    return handle;
  };
  await assert.rejects(files.openForWrite('..'), { code: 'invalid' });
  const file = await files.openForWrite('a/b.json');
  assert.equal(suggested, 'a_b.json');
  assert.equal(file.name, 'chosen.json');
  await Promise.all([
    file.write(new Blob(['a longer first version'])),
    file.write(new Blob(['second'])),
  ]);
  assert.equal(handle.text, 'second');

  const gate = Promise.withResolvers();
  handle.gate = gate.promise;
  const controller = new AbortController();
  const aborted = file.write(new Blob(['third']), {
    signal: controller.signal,
  });
  const next = file.write(new Blob(['fourth']));
  await new Promise(setImmediate);
  controller.abort();
  gate.resolve();
  await assert.rejects(aborted, { name: 'AbortError' });
  await next;
  assert.equal(handle.text, 'fourth');

  const { createWritable } = handle;
  for (const [name, code] of [
    ['NotAllowedError', 'permission_denied'],
    ['AbortError', 'permission_denied'],
    ['NotFoundError', 'not_found'],
    ['NoModificationAllowedError', 'busy'],
    ['QuotaExceededError', 'quota'],
  ]) {
    handle.createWritable = async () => {
      throw new DOMException('Refused', name);
    };
    await assert.rejects(file.write(new Blob(['x'])), { code });
  }
  handle.createWritable = createWritable;

  // Chromium's streams report a source that changed on disk like this.
  const changed = new Blob(['x']);
  changed.stream = () =>
    new ReadableStream({
      pull(controller) {
        controller.error(new TypeError('network error'));
      },
    });
  await assert.rejects(file.write(changed), { code: 'stale' });
  assert.equal(handle.text, 'fourth');
  assert.equal(handle.open, 0);

  const stopped = Promise.withResolvers();
  handle.gate = stopped.promise;
  const last = file.write(new Blob(['fifth']));
  await new Promise(setImmediate);
  file.dispose();
  stopped.resolve();
  await assert.rejects(last, { name: 'AbortError' });
  assert.equal(handle.text, 'fourth');
  assert.equal(handle.open, 0);
  assert.equal(lifetime.subscriptions.length, 0);
  const { opened } = handle;
  await assert.rejects(file.write(new Blob(['x'])), { code: 'closed' });

  const other = await files.openForWrite('c.json');
  lifetime.dispose();
  await assert.rejects(other.write(new Blob(['x'])), { code: 'disposed' });
  assert.equal(handle.opened, opened);
});

test('choosing a file to write reports cancellation, refusal and an early stop', async t => {
  const { window, files, lifetime, dispose } = await uiFixture();
  t.after(dispose);
  const fail = name => {
    window.showSaveFilePicker = async () => {
      throw new DOMException('Refused', name);
    };
  };
  fail('AbortError');
  assert.equal(await files.openForWrite('a'), 'cancelled');
  fail('SecurityError');
  await assert.rejects(files.openForWrite('a'), { code: 'permission_denied' });
  window.showSaveFilePicker = () => new Promise(() => {});
  const controller = new AbortController();
  const { signal } = controller;
  const pick = files.openForWrite('a', { signal });
  controller.abort();
  await assert.rejects(pick, { name: 'AbortError' });
  const last = files.openForWrite('a');
  lifetime.dispose();
  await assert.rejects(last, { code: 'disposed' });

  // An Android WebView can have the function without a working dialog.
  const native = await uiFixture(async () => ({ saved: true }));
  t.after(native.dispose);
  native.window.showSaveFilePicker = window.showSaveFilePicker;
  assert.equal(await native.files.openForWrite('a'), 'unsupported');
});

test('a chosen folder lists its files with their paths', async t => {
  const { window, document, files, dispose } = await uiFixture();
  t.after(dispose);
  assert.equal(await files.pickDirectory(), 'unsupported');
  assert(!document.querySelector('input'));
  Object.defineProperty(window.HTMLInputElement.prototype, 'webkitdirectory', {
    value: false,
    writable: true,
  });
  const pick = files.pickDirectory();
  const input = document.querySelector('input[type=file]');
  assert.equal(input.webkitdirectory, true);
  const nested = Object.assign(new File(['x'], 'b.md'), {
    webkitRelativePath: 'notes/a/b.md',
  });
  const plain = new File(['y'], 'c.md');
  Object.defineProperty(input, 'files', { value: [nested, plain] });
  input.onchange();
  assert.deepEqual(
    (await pick).map(({ path, file }) => [path, file]),
    [
      ['notes/a/b.md', nested],
      ['c.md', plain],
    ]
  );
  const cancelled = files.pickDirectory();
  document.querySelector('input').oncancel();
  assert.deepEqual(await cancelled, []);
  const controller = new AbortController();
  const aborted = files.pickDirectory({ signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert(!document.querySelector('input'));

  const native = await uiFixture(async () => ({ saved: true }));
  t.after(native.dispose);
  Object.defineProperty(
    native.window.HTMLInputElement.prototype,
    'webkitdirectory',
    { value: false, writable: true }
  );
  assert.equal(await native.files.pickDirectory(), 'unsupported');
});

test('clipboard reads and writes text, HTML and pictures', async t => {
  const { navigator, clipboard, ClipboardItem, lifetime, dispose } =
    await uiFixture();
  t.after(dispose);
  await assert.rejects(clipboard.read(), { code: 'unavailable' });
  await assert.rejects(clipboard.write({}), { code: 'invalid' });
  await assert.rejects(clipboard.write({ html: '<b>x</b>' }), {
    code: 'unavailable',
  });
  let written;
  navigator.clipboard = {
    writeText: async value => (written = value),
    readText: async () => '',
  };
  await clipboard.write({ text: 'plain' });
  assert.equal(written, 'plain');
  assert.deepEqual(await clipboard.read(), {
    text: undefined,
    html: undefined,
    images: [],
  });
  navigator.clipboard.write = async items => {
    written = items;
  };
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = new Blob([signature], { type: 'image/png' });
  await clipboard.write({ text: 'x', html: '<b>x</b>', image: png });
  assert.equal(written.length, 1);
  assert.deepEqual(written[0].types, ['text/plain', 'text/html', 'image/png']);
  assert.equal(
    await (await written[0].getType('text/html')).text(),
    '<b>x</b>'
  );
  for (const content of ['garbage', '']) {
    const image = new Blob([content], { type: 'image/png' });
    await assert.rejects(clipboard.write({ image }), { code: 'invalid' });
  }
  await clipboard.write({ text: 'x', html: '<b>x</b>', image: png });
  const svg = new Blob(['<svg/>'], { type: 'image/svg+xml' });
  navigator.clipboard.read = async () => [
    ...written,
    new ClipboardItem({
      'text/plain': new Blob(['y']),
      'image/svg+xml': svg,
      'image/png': png,
    }),
  ];
  const read = await clipboard.read();
  assert.equal(read.text, 'x\ny');
  assert.equal(read.html, '<b>x</b>');
  assert.deepEqual(read.images, [png, png]);

  const refuse = async () => {
    throw new DOMException('Refused', 'NotAllowedError');
  };
  navigator.clipboard = {
    read: refuse,
    readText: refuse,
    write: refuse,
    writeText: refuse,
  };
  const refused = { code: 'permission_denied' };
  await assert.rejects(clipboard.read(), refused);
  await assert.rejects(clipboard.readText(), refused);
  await assert.rejects(clipboard.write({ html: 'x' }), refused);
  await assert.rejects(clipboard.writeText('x'), refused);

  const pending = Promise.withResolvers();
  navigator.clipboard = { read: () => pending.promise };
  const last = clipboard.read();
  lifetime.dispose();
  pending.resolve([]);
  await assert.rejects(last, { code: 'disposed' });
});

test('a newer copy waits for the older one and cancels its picture', async t => {
  const { navigator, clipboard, dispose } = await uiFixture();
  t.after(dispose);
  // Writes in the order in which the content arrives, like Chromium.
  const contents = [];
  let gate;
  navigator.clipboard = {
    writeText: async text => contents.push(text),
    write: async ([item]) => {
      const blobs = await Promise.all(item.types.map(item.getType));
      await gate?.promise;
      contents.push(await blobs[0].text());
    },
  };
  const slow = () => {
    const picture = Promise.withResolvers();
    const image = new Blob(['x'], { type: 'image/png' });
    image.slice = () => ({ arrayBuffer: () => picture.promise });
    return image;
  };
  const aborted = { name: 'AbortError' };
  const older = [
    clipboard.write({ text: 'one', image: slow() }),
    clipboard.write({ text: 'two', image: slow() }),
  ].map(write => assert.rejects(write, aborted));
  await clipboard.writeText('newest');
  await Promise.all(older);
  assert.deepEqual(contents, ['newest']);

  // The browser already has all content of the first one here.
  gate = Promise.withResolvers();
  const late = assert.rejects(
    clipboard.write({ text: 'three', html: 'three' }),
    aborted
  );
  await new Promise(setImmediate);
  const cancelled = assert.rejects(
    clipboard.write({ text: 'four', html: 'four' }),
    aborted
  );
  const last = clipboard.write({ text: 'five' });
  await new Promise(setImmediate);
  assert.deepEqual(contents, ['newest']);
  gate.resolve();
  await Promise.all([late, cancelled, last]);
  assert.deepEqual(contents, ['newest', 'three', 'five']);

  // Nothing is in the way any more.
  await clipboard.writeText('six');
  assert.equal(contents.at(-1), 'six');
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

test('a picker shows a reason and a way to retry for an error without text', async t => {
  const { document, ui, dispose } = await uiFixture();
  t.after(dispose);
  t.mock.method(console, 'error', () => {});
  for (const [reason, text] of [
    [new DOMException('', 'QuotaExceededError'), 'QuotaExceededError'],
    [new Error(), 'Error'],
    ['', 'Unknown error'],
  ]) {
    let failing = true;
    const picked = ui.quickPick(() =>
      failing ? Promise.reject(reason) : [{ label: 'Found', value: 1 }]
    );
    await new Promise(setImmediate);
    const dialog = document.querySelector('dialog');
    const status = dialog.querySelector('[role=status]');
    assert.equal(status.hidden, false);
    assert(status.textContent.startsWith(text), status.textContent);
    failing = false;
    status.querySelector('button').click();
    await new Promise(setImmediate);
    dialog.querySelector('.ext-options button').click();
    assert.equal(await picked, 1);
  }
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

test('a closed panel gives the keys back to the canvas that was in use', async t => {
  const { document, ui, dispose } = await uiFixture();
  t.after(dispose);
  // Nothing has the focus on a canvas. BlockSuite counts one editor as active:
  // the one under the pointer, until something outside of it gets the focus.
  const editors = [true, false].map(active => {
    const editor = document.createElement('editor-host');
    editor.std = { event: { active } };
    editor.addEventListener('pointerenter', () => {
      editor.std.event.active = true;
    });
    document.body.append(editor);
    return editor;
  });
  const active = () => editors.map(editor => editor.std.event.active);
  const open = () => {
    const panel = ui.openPanel('Diagram', () => {});
    editors[0].std.event.active = false;
    return panel;
  };
  open().close();
  assert.deepEqual(active(), [true, false]);
  // A click leaves the caret in the panel. It would move to the page, and
  // BlockSuite gives up the keys when the caret is outside of the editor.
  const clicked = open();
  const text = document.createTextNode('Straight');
  document.querySelector('dialog').append(text);
  document.getSelection().collapse(text, 2);
  clicked.close();
  assert.equal(document.getSelection().rangeCount, 0);
  assert.deepEqual(active(), [true, false]);
  // The user went on in a field, which keeps the keys.
  const panel = open();
  const field = document.createElement('input');
  document.body.append(field);
  field.focus();
  panel.close();
  assert.equal(document.activeElement, field);
  assert.deepEqual(active(), [false, false]);
  field.remove();
  // No editor was in use.
  ui.openPanel('Diagram', () => {}).close();
  assert.deepEqual(active(), [false, false]);
});

test('a form field has a visible label, a description and an announced error', async t => {
  const { document, ui, dispose } = await uiFixture();
  t.after(dispose);
  const { controls } = ui;
  const input = controls.field('Title');
  input.setAttribute('aria-describedby', 'own');
  const row = controls.formField('Board title', input, {
    description: 'Shown on the card.',
    required: true,
  });
  document.body.append(row);
  const byId = id => document.getElementById(id);
  const label = row.querySelector('label');
  assert.equal(label.textContent.replace('*', '').trim(), 'Board title');
  assert.equal(label.htmlFor, input.id);
  assert.equal(input.getAttribute('aria-labelledby'), label.id);
  // The mark is for the eyes. The field itself says that it is required.
  assert.equal(row.querySelector('[aria-hidden=true]').textContent, '*');
  assert(input.required);
  const described = () =>
    input
      .getAttribute('aria-describedby')
      .split(' ')
      .map(id => byId(id)?.textContent ?? id);
  assert.deepEqual(described(), ['own', 'Shown on the card.']);
  // A live region has to be there before it gets text.
  const alert = row.querySelector('[role=alert]');
  assert.equal(alert.textContent, '');
  row.setError('Give it a title.');
  assert.equal(alert.textContent, 'Give it a title.');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.deepEqual(described(), [
    'own',
    'Shown on the card.',
    'Give it a title.',
  ]);
  row.setError();
  assert.equal(alert.textContent, '');
  assert(!input.hasAttribute('aria-invalid'));
  assert.deepEqual(described(), ['own', 'Shown on the card.']);

  // A widget of the plugin without a form control is a named group.
  const widget = document.createElement('div');
  const group = controls.formField('Colour', widget, { error: 'Pick one.' });
  assert.equal(widget.getAttribute('role'), 'group');
  assert.equal(
    widget.getAttribute('aria-labelledby'),
    group.querySelector('.ext-label').id
  );
  assert.equal(group.querySelector('[role=alert]').textContent, 'Pick one.');
  // A list keeps its own role, and its one input takes the name.
  const list = controls.searchableList(
    'Find',
    [{ label: 'a', onClick() {} }],
    ''
  );
  const picker = controls.formField('Owner', list);
  assert.equal(
    list.querySelector('input').getAttribute('aria-labelledby'),
    picker.querySelector('label').id
  );
  assert.throws(
    () => controls.formField(' ', input),
    error => error.code === 'invalid'
  );
  assert.throws(
    () => controls.formField('Name', 'no element'),
    error => error.code === 'invalid'
  );
});

const press = (window, node, key) =>
  node.dispatchEvent(
    new window.KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key,
    })
  );

test('toolbar toggles and menu choices show their state and update in place', async t => {
  const { window, document, ui, dispose } = await uiFixture();
  t.after(dispose);
  const { controls } = ui;
  const calls = [];
  let bold = false;
  const actions = () => [
    {
      label: 'Bold',
      icon: 'M4 4h8v16H4z',
      checked: bold,
      shortcut: '$mod+KeyB',
      onClick: () => {
        bold = !bold;
        bar.update(actions());
      },
    },
    { label: 'Clear', separatorBefore: true, kind: 'danger', onClick() {} },
  ];
  const bar = controls.toolbar('Format', actions(), { iconOnly: true });
  document.body.append(bar);
  const [first, clear] = bar.querySelectorAll('button');
  assert.equal(first.getAttribute('aria-pressed'), 'false');
  assert.equal(first.getAttribute('aria-label'), 'Bold');
  assert.equal(first.getAttribute('aria-keyshortcuts'), 'Control+B');
  assert(first.querySelector('svg.ext-icon[aria-hidden]'));
  assert(clear.classList.contains('ext-danger'));
  assert(bar.querySelector('[role=separator][aria-orientation=vertical]'));
  first.focus();
  first.click();
  // The same button, still focused, now pressed.
  assert.equal(bar.querySelector('button'), first);
  assert.equal(document.activeElement, first);
  assert.equal(first.getAttribute('aria-pressed'), 'true');
  // A reorder keeps the focus on the same action.
  bar.update(actions().reverse());
  assert.equal(document.activeElement, first);
  assert.equal(bar.querySelector('button:last-of-type'), first);
  assert.equal(first.tabIndex, 0);
  // Without the focused action the next one takes the focus.
  bar.update([{ label: 'Clear', onClick() {} }]);
  assert.equal(document.activeElement.textContent, 'Clear');
  bar.update([
    { label: 'Clear', disabled: true, onClick() {} },
    { label: 'Undo', onClick: () => calls.push('undo') },
  ]);
  assert.equal(document.activeElement.textContent, 'Undo');

  let size = 'S';
  const sizes = () =>
    ['S', 'M'].map(label => ({
      label,
      radio: true,
      checked: size === label,
      onClick: () => (size = label),
    }));
  const view = () => [
    { label: 'Wrap', checked: true, onClick() {} },
    { label: 'Size', children: sizes() },
    { label: 'Close', onClick: () => calls.push('close') },
  ];
  const menu = controls.menu('View', view());
  document.body.append(menu);
  menu.click();
  const root = document.getElementById(menu.getAttribute('aria-controls'));
  const item = (label, parent = document) =>
    [...parent.querySelectorAll('[role^=menuitem]')].find(
      el => el.querySelector('.ext-text').textContent === label
    );
  assert.equal(item('Wrap').getAttribute('role'), 'menuitemcheckbox');
  assert.equal(item('Wrap').getAttribute('aria-checked'), 'true');
  const parent = item('Size');
  assert.equal(parent.getAttribute('aria-haspopup'), 'menu');
  assert.equal(parent.getAttribute('aria-expanded'), 'false');
  parent.focus();
  press(window, parent, 'ArrowRight');
  assert.equal(parent.getAttribute('aria-expanded'), 'true');
  const sub = document.getElementById(parent.getAttribute('aria-controls'));
  assert.equal(sub.getAttribute('aria-label'), 'Size');
  assert.equal(document.activeElement, item('S', sub));
  assert.equal(item('S', sub).getAttribute('role'), 'menuitemradio');
  press(window, document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement, item('M', sub));
  // An update keeps both menus and the focus in place.
  size = 'M';
  menu.update(view());
  assert(sub.isConnected);
  assert.equal(document.activeElement, item('M', sub));
  assert.equal(item('M', sub).getAttribute('aria-checked'), 'true');
  assert.equal(item('S', sub).getAttribute('aria-checked'), 'false');
  press(window, document.activeElement, 'ArrowLeft');
  assert(!sub.isConnected);
  assert.equal(document.activeElement, parent);
  press(window, parent, 'ArrowRight');
  press(window, document.activeElement, 'Escape');
  assert.equal(document.activeElement, parent);
  assert(root.isConnected);
  // Without its submenu the focus goes back to the menu.
  press(window, parent, 'ArrowRight');
  menu.update([{ label: 'Wrap', checked: false, onClick() {} }]);
  assert.equal(document.querySelectorAll('[role=menu]').length, 1);
  assert.equal(document.activeElement, item('Wrap'));
  menu.update(view());
  // In right-to-left text the arrows are the other way round. The menu follows
  // its trigger, not the page that it is added to.
  press(window, document.activeElement, 'Escape');
  assert(!root.isConnected);
  menu.style.direction = 'rtl';
  menu.click();
  item('Size').focus();
  press(window, item('Size'), 'ArrowRight');
  assert.equal(document.querySelectorAll('[role=menu]').length, 1);
  press(window, item('Size'), 'ArrowLeft');
  assert.equal(document.querySelectorAll('[role=menu]').length, 2);
  press(window, document.activeElement, 'ArrowRight');
  assert.equal(document.querySelectorAll('[role=menu]').length, 1);
  // Letters go to the item that starts with them.
  press(window, item('Size'), 'c');
  assert.equal(document.activeElement, item('Close'));
  item('Size').click();
  item('S').click();
  assert.equal(size, 'S');
  assert.equal(document.querySelectorAll('[role=menu]').length, 0);
  assert.equal(document.activeElement, menu);
  menu.update([], 'Nothing');
  assert(menu.disabled);
  assert.equal(menu.textContent, 'Nothing');

  // A toolbar item with children opens them as a menu.
  bar.update([{ label: 'More', children: sizes() }]);
  const more = bar.querySelector('button');
  more.focus();
  press(window, more, 'ArrowDown');
  assert.equal(document.activeElement, item('S'));
  press(window, document.activeElement, 'Escape');
  assert.equal(document.activeElement, more);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  for (const bad of [
    [{ label: 'x' }],
    [{ label: 'x', icon: '<svg>', onClick() {} }],
  ]) {
    assert.throws(
      () => controls.toolbar('Bad', bad),
      error => error.code === 'invalid'
    );
  }
});

test('a searchable list updates, keeps its choice and lists the items of submenus', async t => {
  const { window, document, ui, dispose } = await uiFixture();
  t.after(dispose);
  const calls = [];
  const action = label => ({ label, onClick: () => calls.push(label) });
  const list = ui.controls.searchableList(
    'Find',
    [
      action('One'),
      { label: 'Colour', children: [action('Red'), action('Blue')] },
    ],
    'Nothing'
  );
  document.body.append(list);
  const input = list.querySelector('input');
  const chosen = () =>
    list.querySelector('[aria-selected=true] .ext-text')?.textContent;
  const rows = () =>
    [...list.querySelectorAll('[role=option]')].map(el => el.textContent);
  assert.deepEqual(rows(), ['One', 'RedColour', 'BlueColour']);
  input.focus();
  press(window, input, 'ArrowDown');
  assert.equal(chosen(), 'Red');
  list.update([
    action('New'),
    action('One'),
    { ...action('Red'), checked: true },
  ]);
  assert.equal(document.activeElement, input);
  // The chosen action is still there, so it stays chosen.
  assert.equal(chosen(), 'Red');
  list.update([action('New'), action('Green')], 'Look up');
  assert.equal(chosen(), 'New');
  assert.equal(input.getAttribute('aria-label'), 'Look up');
  press(window, input, 'ArrowDown');
  list.update([action('Green'), action('New')]);
  assert.equal(chosen(), 'Green');
  list.update([]);
  assert.equal(list.querySelector('[role=status]').textContent, 'Nothing');
});

test('select, checkbox, date, password, tabs and progress controls', async t => {
  const { window, document, ui, dispose, lifetime } = await uiFixture();
  t.after(dispose);
  const { controls } = ui;
  const seen = [];
  const change = (node, type = 'change') =>
    node.dispatchEvent(new window.Event(type, { bubbles: true }));

  const select = controls.select(
    'Size',
    [
      'S',
      { value: 'm', label: 'Medium', group: 'Big' },
      { value: 'l', group: 'Big' },
    ],
    { value: 'm', onChange: value => seen.push(value) }
  );
  assert.equal(select.getAttribute('aria-label'), 'Size');
  assert.equal(select.value, 'm');
  assert.equal(select.querySelector('optgroup').label, 'Big');
  select.value = 'S';
  change(select);
  select.update(['S', 'XL']);
  assert.equal(select.value, 'S');
  assert.equal(select.querySelectorAll('option').length, 2);

  const box = controls.checkbox('Done', {
    onChange: checked => seen.push(checked),
  });
  assert.equal(box.textContent, 'Done');
  assert.equal(box.input.type, 'checkbox');
  assert(box.contains(box.input));
  box.input.checked = true;
  change(box.input);
  const toggle = controls.checkbox('Wrap', { switch: true, checked: true });
  assert.equal(toggle.input.getAttribute('role'), 'switch');
  assert(toggle.input.checked);

  const date = controls.date('Due', {
    value: '2026-05-01',
    min: '2026-01-01',
    onChange: value => seen.push(value),
  });
  assert.equal(date.type, 'date');
  assert.equal(date.min, '2026-01-01');
  date.value = '2026-06-02';
  change(date);
  assert.equal(controls.date('At', { type: 'time' }).type, 'time');
  assert.equal(controls.field('Key', { type: 'password' }).type, 'password');
  assert.equal(controls.field('Day', { type: 'date' }).type, 'date');
  assert.deepEqual(seen, ['S', true, '2026-06-02']);

  let built = 0;
  const panel = document.createElement('p');
  panel.textContent = 'first';
  const tabs = controls.tabs(
    'Sections',
    [
      { id: 'a', label: 'First', content: panel },
      {
        id: 'b',
        label: 'Second',
        content: () => {
          built++;
          return document.createElement('input');
        },
      },
      { id: 'c', label: 'Off', disabled: true, content: () => panel },
    ],
    { onChange: id => seen.push(id) }
  );
  document.body.append(tabs);
  const [a, b, c] = tabs.querySelectorAll('[role=tab]');
  const shown = () =>
    [...tabs.querySelectorAll('[role=tabpanel]')].filter(el => !el.hidden);
  assert.equal(tabs.selected, 'a');
  assert.equal(a.getAttribute('aria-selected'), 'true');
  assert.equal(a.tabIndex, 0);
  assert.equal(b.tabIndex, -1);
  assert(c.disabled);
  assert.equal(shown()[0].id, a.getAttribute('aria-controls'));
  assert.equal(shown()[0].getAttribute('aria-labelledby'), a.id);
  assert.equal(built, 0);
  a.focus();
  press(window, a, 'ArrowRight');
  assert.equal(document.activeElement, b);
  assert.equal(tabs.selected, 'b');
  assert.equal(built, 1);
  // The disabled tab is passed over, both ways.
  press(window, b, 'ArrowRight');
  assert.equal(document.activeElement, a);
  press(window, a, 'End');
  assert.equal(tabs.selected, 'b');
  assert.equal(built, 1);
  tabs.style.direction = 'rtl';
  press(window, b, 'ArrowRight');
  assert.equal(tabs.selected, 'a');
  assert.deepEqual(seen.slice(3), ['b', 'a', 'b', 'a']);
  tabs.select('b');
  assert.equal(seen.length, 7);
  const field = shown()[0].querySelector('input');
  field.focus();
  tabs.update([
    { id: 'b', label: 'Renamed', content: () => panel },
    { id: 'd', label: 'New', content: () => panel },
  ]);
  // A panel that stays keeps what the user did in it.
  assert.equal(shown()[0].querySelector('input'), field);
  assert.equal(document.activeElement, field);
  assert.equal(b.textContent, 'Renamed');
  assert.equal(tabs.querySelectorAll('[role=tab]').length, 2);

  const progress = controls.progress('Upload', { value: 2, max: 4 });
  assert.equal(progress.getAttribute('aria-label'), 'Upload');
  assert.equal(progress.position, 0.5);
  progress.set(3);
  assert.equal(progress.value, 3);
  progress.set();
  assert(!progress.hasAttribute('value'));
  for (const bad of [
    () => controls.select('', []),
    () => controls.select('S', [{ label: 'no value' }]),
    () => controls.tabs('T', []),
    () => controls.tabs('T', [{ id: 'a', label: 'A' }]),
    () => controls.progress('P', { max: 0 }),
  ]) {
    assert.throws(bad, error => error.code === 'invalid');
  }
  const buttons = [controls.button('Cancel'), controls.button('Save')];
  assert.deepEqual([...controls.footer(buttons).children], buttons);
  lifetime.dispose();
  box.input.checked = false;
  change(box.input);
  assert.equal(seen.length, 7);
  assert.throws(
    () => controls.checkbox('Late'),
    error => error.code === 'disposed'
  );
});

test('tabs that open on another tab do not run the first one', async () => {
  const { document, ui, dispose } = await uiFixture();
  const built = [];
  const items = (disabled = []) =>
    ['a', 'b', 'c'].map(id => ({
      id,
      label: id,
      disabled: disabled.includes(id),
      content: () => {
        built.push(id);
        return document.createElement('div');
      },
    }));
  const tabs = ui.controls.tabs('T', items(), { selected: 'b' });
  assert.equal(tabs.selected, 'b');
  assert.deepEqual(built, ['b']);
  // A tab that cannot open leaves the first one that can.
  for (const [selected, disabled, open] of [
    ['none', [], 'a'],
    ['b', ['a', 'b'], 'c'],
    ['b', ['a', 'b', 'c'], ''],
  ]) {
    built.length = 0;
    const other = ui.controls.tabs('T', items(disabled), { selected });
    assert.equal(other.selected, open);
    assert.deepEqual(built, open ? [open] : []);
  }
  dispose();
});
