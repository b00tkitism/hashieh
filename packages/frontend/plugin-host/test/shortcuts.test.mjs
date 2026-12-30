import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const command = (name, keybinding, rest) => ({
  id: `plugin.${name}`,
  title: `Do ${name}`,
  keybinding,
  ...rest,
});
async function shortcuts(storage = memory(), platform = 'Linux x86_64') {
  const { Shortcuts } = await loadModule('../src/shortcuts.ts', {
    navigator: { platform },
  });
  return new Shortcuts(storage);
}

test('the same keys written in different ways are in conflict', async () => {
  const same = [
    ['$mod+Shift+K', 'Shift+Control+KeyK'],
    ['$mod+/', 'Control+Slash'],
    ['Alt+1', 'Alt+Digit1'],
    ['$mod+J', '$mod+J KeyS'],
  ];
  for (const [first, second] of same) {
    const keys = await shortcuts();
    const [a, b] = [command('a', first), command('b', second)];
    keys.register(a);
    const off = keys.register(b);
    assert.equal(keys.conflict(a), undefined, first);
    assert.deepEqual(keys.conflict(b), { with: 'plugin', title: 'Do a' });
    assert(keys.runs(a) && !keys.runs(b));
    off();
    assert(!keys.has(b.id));
  }
  for (const [first, second] of [
    ['$mod+Shift+K', '$mod+K'],
    ['$mod+J KeyS', '$mod+J KeyD'],
    ['Alt+J', 'Alt+K'],
  ]) {
    const keys = await shortcuts();
    keys.register(command('a', first));
    const b = command('b', second, { keybindingScope: 'app' });
    keys.register(b);
    assert.notEqual(keys.conflict(b)?.with, 'plugin', `${first} ${second}`);
  }
});

test('AFFiNE keeps its shortcuts, in a note and in the app', async () => {
  const keys = await shortcuts();
  keys.app = () => [{ title: 'New page', binding: '$mod+N' }];
  assert.deepEqual(keys.conflict(command('a', 'Control+KeyN')), {
    with: 'app',
    title: 'New page',
  });
  const bold = command('bold', '$mod+B', { editor: { write: true } });
  assert.deepEqual(keys.conflict(bold), { with: 'app' });
  assert(!keys.runs(bold));
  // Outside a note, these keys are free.
  const app = command('app', '$mod+B');
  assert.deepEqual(keys.conflict(app), { with: 'note' });
  assert(keys.runs(app));
});

test('the choice of the user is kept, comes first and can be undone', async () => {
  const storage = memory();
  const keys = await shortcuts(storage);
  const [a, b] = [command('a', 'F8'), command('b', 'F8')];
  let changes = 0;
  keys.changed.subscribe(() => changes++);
  [a, b].forEach(item => keys.register(item));
  keys.choose(b.id, 'F8');
  assert.deepEqual(keys.conflict(a), { with: 'plugin', title: 'Do b' });
  assert.equal(keys.conflict(b), undefined);
  keys.choose(a.id, null);
  assert.equal(changes, 2);
  const reloaded = await shortcuts(storage);
  assert.equal(reloaded.of(a), undefined);
  assert(reloaded.isChosen(a.id) && reloaded.isChosen(b.id));
  reloaded.choose(a.id, undefined);
  reloaded.choose(b.id, undefined);
  assert.equal(reloaded.of(a), 'F8');
  assert.equal(storage.getItem('keybindings') ?? undefined, undefined);
});

test('damaged choices and wrong keys do no harm', async () => {
  for (const saved of ['{', 'null', '7', '[]', '{"plugin.a":7}']) {
    const storage = memory();
    storage.setItem('keybindings', saved);
    const keys = await shortcuts(storage);
    const a = command('a', 'F8');
    assert.equal(keys.of(a), saved.includes('plugin.a') ? undefined : 'F8');
    keys.choose(a.id, 'F9');
    assert.equal(keys.of(a), 'F9');
  }
  const keys = await shortcuts();
  assert.equal(keys.conflict(command('a', 'Hyper+K')), undefined);
});

/** The commands of a plugin as the settings show them. */
async function settings(t, commands, platform = 'Linux x86_64') {
  const window = new Window();
  const globals = {
    window,
    document: window.document,
    navigator: { platform },
    requestAnimationFrame: run => setTimeout(run),
  };
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window,
    document: window.document,
  });
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const labels = new Proxy(
    {},
    {
      get:
        (_, key) =>
        ({ name } = {}) =>
          [String(key).split('.').at(-1), name].filter(Boolean).join(' '),
    }
  );
  const { CommandShortcuts } = await loadModule(
    '../src/shortcut-settings.tsx',
    { ...globals, React },
    { react: React, '@affine/i18n': { useI18n: () => labels } }
  );
  const keys = await shortcuts(memory(), platform);
  commands.forEach(item => keys.register(item));
  const { act, createElement } = React;
  const el = window.document.createElement('div');
  window.document.body.append(el);
  const root = createRoot(el);
  t.after(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      Object.assign(globalThis, previous);
      window.close();
    }
  });
  await act(async () =>
    root.render(
      createElement(CommandShortcuts, {
        runtime: { shortcuts: keys, commandsOf: () => commands },
        entry: {},
        editable: true,
      })
    )
  );
  const button = name =>
    [...el.querySelectorAll('button')].find(
      item => (item.ariaLabel ?? item.getAttribute('aria-label')) === name
    );
  // Until the next frame, which comes after React has drawn.
  const frame = () => new Promise(resolve => setTimeout(resolve));
  const user = async action => {
    await act(async () => action());
    await act(frame);
  };
  return {
    el,
    keys,
    refresh: () => user(() => keys.changed.emit()),
    button,
    click: name => user(() => button(name).click()),
    press: init =>
      user(() => {
        const event = new window.KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ...init,
        });
        el.querySelector('[data-shortcut-field]').dispatchEvent(event);
      }),
  };
}

test('the settings record, remove and reset a shortcut', async t => {
  const { el, keys, button, click, press } = await settings(t, [
    command('a', '$mod+Shift+K'),
    command('b', '$mod+Shift+K'),
  ]);
  assert.match(el.textContent, /conflict Do a/);
  await click('change-for Do b');
  assert(
    el
      .querySelector('[data-shortcut-field]')
      .contains(el.ownerDocument.activeElement)
  );
  await press({ key: 'Shift', code: 'ShiftLeft', shiftKey: true });
  await press({ key: 'x', code: 'KeyX' });
  assert.match(el.querySelector('[role=alert]').textContent, /modifier/);
  assert.equal(keys.isChosen('plugin.b'), false);
  await press({ key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true });
  assert.equal(keys.of(command('b')), '$mod+Shift+J');
  assert.doesNotMatch(el.textContent, /conflict/);
  assert.match(el.textContent, /Ctrl\+Shift\+J/);
  // Without assert.equal, which prints the whole document when it fails.
  assert(el.ownerDocument.activeElement === button('change-for Do b'));
  await click('change-for Do b');
  await press({ key: 'Escape', code: 'Escape' });
  assert.equal(keys.of(command('b')), '$mod+Shift+J');
  await click('remove-for Do b');
  assert.equal(keys.of(command('b', 'F8')), undefined);
  assert(!button('remove-for Do b'));
  await click('reset-for Do b');
  assert.equal(keys.of(command('b', 'F8')), 'F8');
  assert(!button('reset-for Do b'));
});

test('recorded keys do not depend on what Shift and Option type', async t => {
  for (const [platform, init, expected] of [
    [
      'Linux',
      { key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true },
      '$mod+Shift+Digit1',
    ],
    ['Linux', { key: 'F9', code: 'F9' }, 'F9'],
    ['Linux', { key: 'ز', code: 'KeyC', altKey: true }, 'Alt+KeyC'],
    ['Linux', { key: 'k', code: 'KeyK', metaKey: true }, 'Meta+K'],
    [
      'MacIntel',
      { key: 'å', code: 'KeyA', altKey: true, metaKey: true },
      '$mod+Alt+KeyA',
    ],
    ['MacIntel', { key: 'k', code: 'KeyK', ctrlKey: true }, 'Control+K'],
    ['Linux', { key: 'Enter', code: 'Enter', shiftKey: true }, undefined],
  ]) {
    await t.test(`${platform} ${JSON.stringify(init)}`, async t => {
      const { keys, click, press } = await settings(
        t,
        [command('a')],
        platform
      );
      await click('change-for Do a');
      await press(init);
      assert.equal(keys.of(command('a')), expected);
    });
  }
});

test('an update with other default keys leaves the choice of the user alone', async () => {
  const storage = memory();
  const review = keybinding => command('review', keybinding);
  const before = await shortcuts(storage);
  assert.equal(before.of(review('$mod+Shift+R')), '$mod+Shift+R');
  assert.equal(before.of(review('Alt+Shift+R')), 'Alt+Shift+R');
  for (const chosen of ['$mod+Shift+R', 'F8', null]) {
    before.choose('plugin.review', chosen);
    const after = await shortcuts(storage);
    assert.equal(after.of(review('Alt+Shift+R')), chosen ?? undefined);
  }
});

test('system shortcuts can be reassigned from a non-Latin layout and removed without changing local keys', async t => {
  for (const [platform, event, expected] of [
    ['Linux', { ctrlKey: true, key: 'ز', code: 'KeyC' }, '$mod+Alt+Shift+C'],
    ['MacIntel', { metaKey: true, key: 'Å', code: 'KeyA' }, '$mod+Alt+Shift+A'],
  ])
    await t.test(platform, async t => {
      const row = command('a', 'F2');
      const { keys, refresh, click, press, button } = await settings(
        t,
        [row],
        platform
      );
      const reassigned = [];
      keys.system.set(row.id, {
        keybinding: '$mod+Shift+F8',
        reassign: async value => {
          reassigned.push(value);
          return 'cancelled';
        },
        dispose() {
          keys.system.delete(row.id);
          keys.changed.emit();
        },
      });
      await refresh();
      await click('change-for global · Do a');
      await press({ ...event, shiftKey: true, altKey: true });
      assert.deepEqual(reassigned, [expected]);
      assert.equal(keys.system.get(row.id).keybinding, '$mod+Shift+F8');
      await click('remove-for global · Do a');
      assert(!button('remove-for global · Do a'));
      assert.equal(keys.of(row), 'F2');
    });
});
