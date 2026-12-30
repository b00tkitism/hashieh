import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { Window } from 'happy-dom';
import React, { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';

import { loadModule } from './load-module.mjs';

const core = createRequire(new URL('../../core/package.json', import.meta.url));
const router = core('react-router-dom');
const dir = '../../core/src/modules/workbench/view/';
const { createNavigableHistory } = await loadModule(
  '../../core/src/utils/navigable-history.ts'
);
const guards = await loadModule(dir + 'leave-guard.ts');
const { Lifetime } = await loadModule('../src/lifetime.ts');
const owner = 'org.example.words';
const id = 'words.board';
const address = '/plugin/' + owner + '/' + id;
const basename = '/workspace/synthetic';
const first = address + '/one?p.a=1';

test('Z06 a clamped Back event cannot spend an unsaved decision', () => {
  const history = createNavigableHistory({ initialEntries: [first] });
  let asks = 0;
  const off = guards.blockViewNavigation(history, () => ++asks > 0);
  history.back();
  history.forward();
  assert.equal(asks, 0);
  history.push('/elsewhere');
  assert.equal(asks, 1);
  off();
});

test('Z06 declining one or several split-pane closures retains every pending edit', async () => {
  const { Workbench } = await loadModule(
    dir + '../entities/workbench.ts',
    {},
    {
      '@affine/core/modules/navigation/utils': {},
      '@affine/env/constant': {},
      '@toeverything/infra': { Entity: class {}, LiveData: class {} },
      'lodash-es': {},
      nanoid: {},
      './view': {},
      '../view/leave-guard': guards,
    }
  );
  const pane = () => ({
    history: createNavigableHistory(),
    size$: { next() {} },
  });
  const a = pane(),
    b = pane(),
    c = pane();
  const bench = Object.assign(Object.create(Workbench.prototype), {
    views$: {
      value: [a, b, c],
      next(value) {
        this.value = value;
      },
    },
    activeViewIndex$: { value: 0 },
    active() {},
  });
  const { UnsavedWork } = await loadModule('../src/unsaved-work.ts', {
    confirm: question => question.includes('Allowed'),
  });
  const work = new UnsavedWork();
  const hold = (pane, label) =>
    work.holdView({ name: 'Board' }, label, check =>
      guards.blockViewNavigation(pane.history, check)
    );
  const first = hold(b, 'Allowed');
  const second = hold(c, 'Declined');
  bench.close(c);
  assert.equal(bench.views$.value.length, 3);
  bench.closeOthers(a);
  assert.equal(bench.views$.value.length, 3);
  assert.equal(first.active, true);
  assert.equal(second.active, true);
  second.dispose();
  bench.closeOthers(a);
  assert.deepEqual(bench.views$.value, [a]);
  first.dispose();
  assert.deepEqual(work.labels(), []);
});

test('Z06 a blocked workbench history leaves the other pane usable', () => {
  const active = createNavigableHistory({ initialEntries: [first] });
  const beside = createNavigableHistory({ initialEntries: [first] });
  const stop = guards.blockViewNavigation(active, () => false);
  assert.throws(() => guards.blockViewNavigation(active, () => true));
  assert.equal(guards.blockBrowserNavigation(beside), false);
  assert.equal(guards.blockBrowserNavigation(active), true);
  active.push('/other');
  active.replace('/other');
  assert.equal(active.location.pathname, address + '/one');
  beside.push('/other');
  assert.equal(beside.location.pathname, '/other');
  stop();
  const off = guards.blockViewNavigation(active, () => true);
  stop();
  active.push('/other');
  assert.equal(active.location.pathname, '/other');
  assert.equal(active.index, 1);
  off();
});

async function setup(t, initial = first) {
  const window = new Window();
  const globals = {
    React,
    window,
    document: window.document,
    BUILD_CONFIG: { enablePlugins: true, deploymentPlugins: true },
  };
  const dom = {
    window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(
    Object.keys(dom).map(key => [key, globalThis[key]])
  );
  Object.assign(globalThis, dom);
  const el = window.document.createElement('main');
  window.document.body.append(el);
  const root = createRoot(el);
  let browser;
  t.after(async () => {
    await act(async () => root.unmount());
    browser?.dispose();
    Object.assign(globalThis, previous);
    window.close();
  });

  const history = createNavigableHistory({ initialEntries: [initial] });
  const pane = history => ({
    history,
    location$: {
      get value() {
        return history.location;
      },
    },
  });
  let view = pane(history);
  const i18n = new Proxy({}, { get: (_, key) => () => key });
  const infra = {
    useService: () => ({ view, workspace: { id: 'synthetic' } }),
    useLiveData: data => data.value,
  };
  const mocks = {
    react: React,
    '@affine/i18n': { I18n: i18n, useI18n: () => i18n },
    '@toeverything/infra': infra,
  };
  const confirm = t.mock.fn(() => false);
  const { UnsavedWork } = await loadModule(
    '../src/unsaved-work.ts',
    { ...globals, confirm },
    mocks
  );
  const work = new UnsavedWork();
  const seen = [];
  const registration = {
    owner: { lifetime: new Lifetime(), manifest: { id: owner, name: 'Words' } },
    fn(container, props) {
      const show = next => {
        container.textContent = 'Private ' + next.route.path.join('/');
        seen.push(next);
      };
      show(props);
      return { update: show, dispose() {} };
    },
  };
  const host = {
    fire: async () => {},
    views: {
      find: key =>
        key === owner
          ? { view: { title: 'Board' }, registration }
          : { problem: 'missing' },
    },
    unsavedWork: work,
  };
  const views = await loadModule('../src/views.tsx', globals, {
    ...mocks,
    './runtime': { host, usePluginRevision: () => 1 },
    './slots': { PluginSlot: () => null },
    './glyph': { Glyph: () => null },
  });
  const { PluginViewPage } = await loadModule(
    '../../core/src/components/plugin-view/index.tsx',
    globals,
    {
      ...mocks,
      '@affine-ext/host': views,
      '@affine/core/modules/cloud': {},
      '@affine/core/modules/dialogs': {},
      '@affine/core/modules/navigation': {},
      '@affine/core/modules/workbench': {
        ViewIcon: () => null,
        ViewTitle: ({ title }) => createElement('h1', {}, title),
      },
      '@affine/core/modules/workbench/services/view': {},
      '@affine/core/modules/workspace': {},
      '@affine/core/utils': {},
      '../../modules/workbench/view/leave-guard': guards,
      './uncover-page': {},
    }
  );
  const { useBindWorkbenchToBrowserRouter } = await loadModule(
    dir + 'browser-adapter.ts',
    globals,
    {
      ...mocks,
      'react-router-dom': router,
      './leave-guard': guards,
    }
  );
  const workbench = { activeView$: { value: view } };
  const snapshot = () => view.history.location;
  let back, select;
  function Page() {
    const [, redraw] = React.useReducer(n => n + 1, 0);
    select = next => {
      view = workbench.activeView$.value = pane(next);
      redraw();
    };
    back = useBindWorkbenchToBrowserRouter(workbench, basename);
    useSyncExternalStore(view.history.listen, snapshot);
    return createElement(PluginViewPage, {}, ({ body }) => body);
  }
  browser = router.createMemoryRouter(
    [{ path: '*', element: createElement(Page) }],
    { initialEntries: [basename + initial] }
  );
  await act(async () =>
    root.render(createElement(router.RouterProvider, { router: browser }))
  );
  return {
    history,
    browser,
    back: expected => back(expected),
    select: next => select(next),
    el,
    confirm,
    work,
    seen,
    current: () => seen.at(-1),
  };
}

test('Z06 page and browser histories respect the same per-instance decision on Back and Forward', async t => {
  const { history, browser, el, confirm, work, current } = await setup(t);
  const initial = current();
  assert.deepEqual(initial.route.path, ['one']);
  assert.deepEqual(initial.params, { a: '1' });
  await act(async () => initial.view.setTitle('Title of one'));
  await act(async () => initial.view.setParams({ a: '2' }));
  assert.equal(el.querySelector('h1').textContent, 'Title of one');
  assert.equal(initial.route.signal.aborted, true);
  assert.equal(browser.state.location.search, '?p.a=2');
  await act(async () =>
    current().view.setRoute({ path: ['two', 'child'] }, { history: 'push' })
  );
  assert.equal(el.querySelector('h1').textContent, 'Board');
  assert.equal(
    browser.state.location.pathname,
    basename + address + '/two/child'
  );
  current().view.unsavedWork('Notes');
  await act(async () => history.back());
  assert.equal(confirm.mock.callCount(), 1);
  await act(async () => browser.navigate(-1));
  assert.equal(confirm.mock.callCount(), 2);
  assert.equal(
    browser.state.location.pathname,
    basename + address + '/two/child'
  );
  assert.equal(history.location.pathname, address + '/two/child');
  assert.deepEqual(work.labels(), ['Words: Notes']);
  confirm.mock.mockImplementation(() => true);
  await act(async () => browser.navigate(-1));
  assert.equal(confirm.mock.callCount(), 3);
  assert.deepEqual(work.labels(), []);
  assert.equal(history.location.pathname, address + '/one');
  assert.equal(el.querySelector('h1').textContent, 'Board');
  await act(async () => browser.navigate(1));
  assert.deepEqual(current().route.path, ['two', 'child']);
  assert.equal(confirm.mock.callCount(), 3);
});

test('Z06 switching split panes retains each address and mirrors the active one', async t => {
  const { history, browser, select, current } = await setup(t);
  const other = createNavigableHistory({
    initialEntries: [address + '/other'],
  });
  await act(async () => select(other));
  assert.equal(other.location.pathname, address + '/other');
  assert.equal(browser.state.location.pathname, basename + address + '/other');
  await act(async () => current().view.setRoute({ path: ['child'] }));
  await act(async () => select(history));
  assert.equal(history.location.pathname, address + '/one');
  assert.equal(browser.state.location.pathname, basename + address + '/one');
  assert.equal(other.location.pathname, address + '/child');
});

test('Z06 mobile Back preserves the next browser step for a matched history push', async t => {
  const { current, back, confirm, browser } = await setup(t);
  assert.equal(back(first), false);
  await act(async () =>
    current().view.setRoute({ path: ['two'] }, { history: 'push' })
  );
  assert.equal(back('/other'), false);
  current().view.unsavedWork('Nested edit');
  await act(async () => assert.equal(back(first), true));
  assert.equal(confirm.mock.callCount(), 1);
  assert.deepEqual(current().route.path, ['two']);
  confirm.mock.mockImplementation(() => true);
  await act(async () => assert.equal(back(first), true));
  assert.equal(confirm.mock.callCount(), 2);
  assert.deepEqual(current().route.path, ['one']);
  await act(async () => browser.navigate(1));
  assert.deepEqual(current().route.path, ['two']);
});

test('Z06 loss of a route removes its content and title and Retry creates a fresh instance', async t => {
  const { current, el, work } = await setup(t);
  const old = current();
  old.view.unsavedWork('Edit');
  await act(async () => old.view.setTitle('Private title'));
  await act(async () => old.route.unavailable());
  assert.equal(old.view.signal.aborted, true);
  assert.deepEqual(work.labels(), []);
  assert.doesNotMatch(el.textContent, /Private/);
  assert.match(el.textContent, /404\.hint/);
  assert.equal(el.querySelector('button').textContent, 'Retry');
  await act(async () => el.querySelector('button').click());
  assert.notEqual(current().view, old.view);
  assert.match(el.textContent, /Private one/);
  assert.doesNotMatch(el.textContent, /Private title/);
});

test('Z06 repeated fields and a missing deployed package do not mount or offer settings', async t => {
  const { seen, el, history } = await setup(t, first + '&p.a=2');
  assert.equal(seen.length, 0);
  assert.match(el.textContent, /404\.hint/);
  await act(async () => history.push('/plugin/org.example.other/other.main'));
  assert.equal(seen.length, 0);
  assert.match(el.textContent, /plugins\.unavailable/);
  assert.equal(el.querySelector('button'), null);
});

test('Z06 following a malformed link resets the previous workbench title', async t => {
  const { current, el, history } = await setup(t);
  const prior = current();
  await act(async () => prior.view.setTitle('Private title'));
  await act(async () => history.push(first + '&p.a=3'));
  assert.equal(prior.view.signal.aborted, true);
  assert.match(el.textContent, /404\.hint/);
  assert.equal(
    el.querySelector('h1')?.textContent,
    'com.affine.notFoundPage.title'
  );
});
