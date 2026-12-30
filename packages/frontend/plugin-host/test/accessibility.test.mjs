import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';
import { i18n, uiFixture } from './ui-fixture.mjs';

const invalid = { code: 'invalid' };
const limit = { code: 'limit' };
const unavailable = { code: 'unavailable' };
const wait = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

async function setup(t) {
  const page = await uiFixture();
  const { window, document } = page;
  const queries = new Map();
  function media(query) {
    let source = queries.get(query);
    if (!source) {
      source = new window.EventTarget();
      source.matches = false;
      queries.set(query, source);
    }
    return source;
  }
  const modules = await loadModule(
    './accessibility-fixture.ts',
    { ...page, matchMedia: media },
    { '@affine/i18n': i18n }
  );
  const { Lifetime, Signal } = modules;
  const lifetime = new Lifetime();
  const accounts = new Set();
  const activeChanged = new Signal();
  const controller = new AbortController();
  const access = {
    watchAccount(fn) {
      accounts.add(fn);
      return () => accounts.delete(fn);
    },
  };
  const host = {
    dataAccount: 'alice',
    binding: {
      workspace: { id: 'workspace' },
      session: controller.signal,
      activeChanged,
      organisation: () => ({ access }),
    },
  };
  const entry = {
    lifetime,
    manifest: { id: 'org.example.accessible', name: 'Calendar' },
  };
  const ui = {
    ...modules.ui(lifetime),
    ...modules.platformUI(lifetime),
    ...modules.accessibilityUI({ host, entry }, () => lifetime.assertActive()),
  };
  const preference = (query, value) => {
    const source = media(query);
    source.matches = value;
    source.dispatchEvent(new window.Event('change'));
  };
  const key = (name, options = {}) =>
    document.activeElement.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: name,
        bubbles: true,
        cancelable: true,
        ...options,
      })
    );
  const button = (label = 'Go') => ui.controls.button(label);
  const buttons = () =>
    ['One', 'Two', 'Three', 'Four'].map(label => button(label));
  const stop = () => lifetime.dispose();
  t.after(() => {
    stop();
    page.dispose();
  });
  return {
    ui,
    window,
    document,
    host,
    access,
    accounts,
    activeChanged,
    controller,
    lifetime,
    modules,
    preference,
    button,
    buttons,
    key,
    stop,
  };
}

test('speech uses the attributed host live regions without a visual toast and allows cancellation', async t => {
  const { ui, document, lifetime, accounts } = await setup(t);
  const first = ui.announce('داده ذخیره شد');
  const second = ui.announce('Retry <b>quickly</b>', 'assertive');
  const polite = document.querySelector('.affine-ext-toasts [role=status]');
  const alert = document.querySelector('.affine-ext-toasts [role=alert]');
  assert.equal(polite.getAttribute('aria-live'), 'polite');
  assert.equal(alert.getAttribute('aria-live'), 'assertive');
  assert.equal(document.querySelector('.ext-toast-list').childElementCount, 0);
  assert.equal(polite.textContent, '');
  await wait(140);
  assert.equal(polite.textContent, 'Calendar · داده ذخیره شد');
  assert.equal(alert.textContent, 'Calendar · Retry <b>quickly</b>');
  assert.equal(alert.querySelector('b'), null);
  first.dispose();
  assert.equal(polite.textContent, '');
  second.dispose();
  assert.equal(document.querySelector('.affine-ext-toasts'), null);
  assert.equal(lifetime.subscriptions.length, 0);
  assert.equal(accounts.size, 0);
});

test('delivery is bounded, validates localized labels and cannot outlive the account, page or plugin', async t => {
  const s = await setup(t);
  for (const text of ['', ' ', 'a\nb', 'X\u202e', 'a'.repeat(513), 1])
    assert.throws(() => s.ui.announce(text), invalid);
  assert.throws(() => s.ui.announce('Done', 'urgent'), invalid);
  s.ui.announce('First');
  s.activeChanged.emit();
  assert.equal(s.accounts.size, 0);
  s.ui.announce('Second');
  for (const end of s.accounts) end();
  assert.equal(s.accounts.size, 0);
  for (let i = 0; i < 4; i++) s.ui.announce('Change').dispose();
  assert.throws(() => s.ui.announce('Too soon'), limit);
  assert.equal(s.document.querySelector('.affine-ext-toasts'), null);
  s.stop();
  assert.throws(() => s.ui.announce('After stop'), { code: 'disposed' });
  await wait(140);
  assert.equal(s.document.querySelector('.affine-ext-toasts'), null);
});

test('withdraws pending speech on account changes and synchronous stale account detection', async t => {
  const s = await setup(t);
  s.ui.announce('Withdrawn');
  s.host.dataAccount = 'bob';
  await wait(140);
  assert.equal(s.document.querySelector('.affine-ext-toasts'), null);
  assert.equal(s.accounts.size, 0);
  s.access.watchAccount = end => {
    s.accounts.add(end);
    end();
    return () => s.accounts.delete(end);
  };
  assert.throws(() => s.ui.announce('Withdrawn'), unavailable);
  assert.equal(s.ui.rememberFocus().restore(), false);
  assert.equal(s.accounts.size, 0);
  assert.equal(s.lifetime.subscriptions.length, 0);
});

test('Z01 only the active owner’s toolbar can restore focus in the mobile sheet', async t => {
  const { ui, document, button, modules, host } = await setup(t);
  const sheet = document.createElement('dialog');
  document.body.append(sheet);
  const a = button('Mark'),
    b = button('Return'),
    outside = button('Review');
  const group = ui.keyboardGroup('Owner', [a, b]);
  const lifetime = new modules.Lifetime();
  t.after(() => lifetime.dispose());
  const otherOwner = modules.accessibilityUI(
    {
      host,
      entry: { lifetime, manifest: { id: 'org.example.other', name: 'Other' } },
    },
    () => {}
  );
  sheet.append(group.element, outside);
  sheet.showModal();
  a.focus();
  assert.equal(ui.rememberFocus().restore(), false);
  modules.mobileSheets.add(sheet);
  const mark = ui.rememberFocus();
  assert.equal(otherOwner.rememberFocus().restore(), false);
  b.focus();
  assert.equal(mark.restore(), true);
  assert.equal(document.activeElement, a);
  const stale = ui.rememberFocus();
  group.dispose();
  assert.equal(stale.restore(), false);
  outside.focus();
  assert.equal(ui.rememberFocus().restore(), false);
  assert.throws(() => ui.announce('Decision'), unavailable);
  sheet.close();
});

test('live announcements follow an owned panel and cannot cross a foreign dialog', async t => {
  const s = await setup(t);
  const panel = s.ui.openPanel('Actions', root => {
    root.append(s.button('Invite'));
    return { dispose() {} };
  });
  const button = s.document.querySelector('dialog .ext-button');
  button.focus();
  const saved = s.ui.rememberFocus();
  s.ui.announce('Draft');
  const dialog = s.document.createElement('dialog');
  const choice = s.button('Continue');
  dialog.append(choice);
  s.document.body.append(dialog);
  dialog.showModal();
  choice.focus();
  assert.throws(() => s.ui.announce('Wrong dialog'), unavailable);
  assert.equal(saved.restore(), false);
  assert.equal(s.document.activeElement, choice);
  await wait(140);
  assert.equal(s.document.querySelector('.affine-ext-toasts'), null);
  dialog.close();
  panel.dispose();
});

test('horizontal arrows follow direction, skip disabled buttons and leave unrelated input alone', async t => {
  const s = await setup(t);
  const [a, b, c, d] = s.buttons();
  b.disabled = true;
  const group = s.ui.keyboardGroup('Drawing tools', [a, b, c, d]);
  s.document.body.append(group.element);
  assert.equal(group.element.getAttribute('aria-label'), 'Drawing tools');
  assert.equal(group.element.getAttribute('aria-orientation'), 'horizontal');
  const tabs = () => [a, b, c, d].map(button => button.tabIndex);
  assert.deepEqual(tabs(), [0, -1, -1, -1]);
  a.focus();
  assert.equal(s.key('ArrowRight'), false);
  assert.equal(s.document.activeElement, c);
  assert.deepEqual(tabs(), [-1, -1, 0, -1]);
  for (const extra of [
    { isComposing: true },
    { shiftKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
  ])
    assert.equal(s.key('ArrowRight', extra), true);
  assert.equal(s.document.activeElement, c);
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape', ' '])
    assert.equal(s.key(key), true);
  group.element.style.direction = 'rtl';
  s.key('ArrowLeft');
  assert.equal(s.document.activeElement, d);
  s.key('ArrowLeft');
  assert.equal(s.document.activeElement, a);
  s.key('ArrowRight');
  assert.equal(s.document.activeElement, d);
  s.key('Home');
  assert.equal(s.document.activeElement, a);
  s.key('End');
  assert.equal(s.document.activeElement, d);
});

test('vertical groups refresh hidden controls, keep a single tab stop and restore original tab attributes', async t => {
  const s = await setup(t);
  const [a, b, c, d] = s.buttons();
  b.tabIndex = 3;
  c.setAttribute('aria-disabled', 'true');
  d.hidden = true;
  const group = s.ui.keyboardGroup('Choice', [a, b, c, d], {
    orientation: 'vertical',
    wrap: false,
  });
  s.document.body.append(group.element);
  assert.equal(group.element.getAttribute('aria-orientation'), 'vertical');
  a.focus();
  s.key('ArrowDown');
  assert.equal(s.document.activeElement, b);
  s.key('ArrowDown');
  assert.equal(s.document.activeElement, b);
  b.disabled = true;
  await wait(10);
  assert.equal(a.tabIndex, 0);
  d.hidden = false;
  group.refresh();
  a.focus();
  assert.equal(s.key('ArrowLeft'), true);
  s.key('ArrowDown');
  assert.equal(s.document.activeElement, d);
  s.key('ArrowUp');
  assert.equal(s.document.activeElement, a);
  group.dispose();
  group.dispose();
  assert.equal(s.key('ArrowDown'), true);
  assert.deepEqual(
    [a, b, c, d].map(button => button.getAttribute('tabindex')),
    [null, '3', null, null]
  );
  assert.equal(s.lifetime.subscriptions.length, 0);
});

test('toolbar rejects live, duplicate, anonymous, foreign, malformed and oversized controls before moving them', async t => {
  const s = await setup(t);
  const [a, b] = s.buttons();
  s.document.body.append(b);
  for (const rows of [
    [],
    [a, b],
    [a, a],
    [s.document.createElement('button')],
    [s.document.createElement('a')],
    null,
  ])
    assert.throws(() => s.ui.keyboardGroup('Actions', rows), invalid);
  assert.throws(
    () => s.ui.keyboardGroup('X', [a], { orientation: 'diagonal' }),
    invalid
  );
  assert.throws(
    () => s.ui.keyboardGroup('X', [a], { wrap: true, role: 'dialog' }),
    invalid
  );
  assert.throws(() => s.ui.keyboardGroup(' ', [a]), invalid);
  assert.throws(
    () =>
      s.ui.keyboardGroup(
        'X',
        Array.from({ length: 101 }, () => s.button())
      ),
    limit
  );
  assert.equal(a.parentNode, null);
  assert.equal(b.parentNode, s.document.body);
  const group = s.ui.keyboardGroup('Actions', [a]);
  s.document.body.append(group.element);
  s.stop();
  assert.equal(a.hasAttribute('tabindex'), false);
  assert.throws(() => s.ui.keyboardGroup('Actions', s.buttons()), {
    code: 'disposed',
  });
});

test('bookmarks restore once within the owning toolbar and cannot steal a user’s new focus', async t => {
  const s = await setup(t);
  const [a, b] = s.buttons();
  const group = s.ui.keyboardGroup('Row', [a, b]);
  const input = s.ui.controls.field('Other');
  s.document.body.append(group.element, input);
  a.focus();
  const back = s.ui.rememberFocus();
  b.focus();
  assert.equal(back.restore(), true);
  assert.equal(s.document.activeElement, a);
  assert.equal(back.restore(), false);
  const leave = s.ui.rememberFocus();
  input.focus();
  assert.equal(leave.restore(), false);
  assert.equal(s.document.activeElement, input);
  const field = s.ui.rememberFocus();
  input.blur();
  assert.equal(field.restore(), true);
  assert.equal(s.document.activeElement, input);
  assert.equal(s.accounts.size, 0);
});

test('bookmarks cannot follow a recycled list row or cross a page switch, removal or revocation', async t => {
  const s = await setup(t);
  const button = s.button();
  let key = 'first';
  s.modules.itemFinders.add(element => (element === button ? key : undefined));
  s.document.body.append(button);
  button.focus();
  const first = s.ui.rememberFocus();
  button.blur();
  key = 'second';
  assert.equal(first.restore(), false);
  button.focus();
  const hidden = s.ui.rememberFocus();
  button.hidden = true;
  assert.equal(hidden.restore(), false);
  button.hidden = false;
  for (const end of [
    () => s.activeChanged.emit(),
    () => s.window.dispatchEvent(new s.window.Event('popstate')),
    () => {
      for (const cancel of s.accounts) cancel();
    },
    () => button.remove(),
    () => s.controller.abort(),
  ]) {
    s.document.body.append(button);
    button.focus();
    const saved = s.ui.rememberFocus();
    button.blur();
    end();
    assert.equal(saved.restore(), false);
    assert.equal(s.accounts.size, 0);
  }
  assert.equal(s.lifetime.subscriptions.length, 0);
});

test('bookmarks are bounded, disposable and released on unload', async t => {
  const s = await setup(t);
  const button = s.button();
  s.document.body.append(button);
  button.focus();
  const saved = Array.from({ length: 16 }, () => s.ui.rememberFocus());
  assert.throws(s.ui.rememberFocus, limit);
  saved[0].dispose();
  assert.equal(saved[0].restore(), false);
  const extra = s.ui.rememberFocus();
  s.stop();
  assert.equal(extra.restore(), false);
  assert.equal(s.accounts.size, 0);
  assert.equal(s.lifetime.subscriptions.length, 0);
});

test('user display preferences follow media updates without duplicates or stale listeners', async t => {
  const s = await setup(t);
  const changes = [];
  const sub = s.ui.onAppearanceChange(value => changes.push(value));
  const initial = s.ui.appearance();
  assert.equal(initial.contrast, 'default');
  assert.equal(initial.forcedColors, false);
  assert.equal(initial.reducedTransparency, false);
  s.preference('(prefers-contrast: more)', true);
  s.preference('(prefers-contrast: more)', true);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].contrast, 'more');
  s.preference('(prefers-contrast: more)', false);
  s.preference('(prefers-contrast: less)', true);
  assert.equal(changes.at(-1).contrast, 'less');
  s.preference('(prefers-contrast: less)', false);
  s.preference('(prefers-contrast: custom)', true);
  s.preference('(prefers-reduced-transparency: reduce)', true);
  s.preference('(forced-colors: active)', true);
  assert.deepEqual(changes.at(-1), {
    ...initial,
    contrast: 'custom',
    reducedTransparency: true,
    forcedColors: true,
  });
  sub.dispose();
  const count = changes.length;
  s.preference('(forced-colors: active)', false);
  assert.equal(changes.length, count);
  assert.equal(s.ui.appearance().forcedColors, false);
});
test('a same-turn button transfer keeps one tab stop across observer and explicit owner cleanup', async t => {
  const s = await setup(t);
  for (const disposeFirst of [false, true]) {
    const [a, b, c] = s.buttons();
    const A = s.ui.keyboardGroup('A', [a, b]);
    s.document.body.append(A.element);
    assert.equal(b.tabIndex, -1);
    b.focus();
    const back = s.ui.rememberFocus();
    a.focus();
    b.remove();
    const B = s.ui.keyboardGroup('B', [c, b]);
    s.document.body.append(B.element);
    if (disposeFirst) A.dispose();
    await wait(10);
    assert.equal(c.tabIndex, 0);
    assert.equal(b.getAttribute('tabindex'), '-1');
    assert.equal(B.element.querySelectorAll('button[tabindex="0"]').length, 1);
    c.focus();
    assert.equal(back.restore(), false);
    assert.equal(s.document.activeElement, c);
    A.dispose();
    B.dispose();
    assert.equal(b.hasAttribute('tabindex'), false);
  }
});
test('modal and hidden ancestors preserve one local tab stop without allowing focus restoration underneath', async t => {
  const s = await setup(t);
  const section = s.document.createElement('section');
  const [a, b] = s.buttons();
  const group = s.ui.keyboardGroup('Foreground', [a, b]);
  section.append(group.element);
  s.document.body.append(section);
  for (const attr of ['hidden', 'inert', 'aria-hidden', 'aria-disabled']) {
    a.disabled = false;
    a.focus();
    const back = s.ui.rememberFocus();
    a.blur();
    section.setAttribute(attr, 'true');
    b.classList.toggle('changed');
    a.disabled = true;
    await wait(10);
    assert.deepEqual([a.tabIndex, b.tabIndex], [-1, 0]);
    a.disabled = false;
    assert.equal(back.restore(), false);
    section.removeAttribute(attr);
    await wait(10);
    assert.equal(b.tabIndex, 0);
    b.focus();
    s.key('Home');
    assert.equal(s.document.activeElement, a);
  }
  section.style.visibility = 'hidden';
  a.disabled = true;
  await wait(10);
  assert.equal(b.tabIndex, 0);
  section.style.visibility = 'visible';
  b.focus();
  assert.equal(s.document.activeElement, b);
});
test('desktop route and pane transitions cancel pending speech and persistent focus at the same browser URL', async t => {
  const s = await setup(t);
  const routes = new Set();
  s.host.binding.activeDocId = 'unchanged';
  s.host.binding.workbench = () => ({
    check() {},
    watch(fn) {
      routes.add(fn);
      return () => routes.delete(fn);
    },
  });
  const button = s.button();
  s.document.body.append(button);
  button.focus();
  const back = s.ui.rememberFocus();
  button.blur();
  s.ui.announce('Pending');
  assert.equal(routes.size, 2);
  const url = s.window.location.href;
  for (const fn of routes) fn();
  assert.equal(s.window.location.href, url);
  assert.equal(s.host.binding.activeDocId, 'unchanged');
  assert.equal(back.restore(), false);
  assert.equal(routes.size, 0);
  assert.equal(s.accounts.size, 0);
  assert.equal(s.document.querySelector('.affine-ext-toasts'), null);
  s.ui.announce('Current').dispose();
  assert.equal(routes.size, 0);
});
