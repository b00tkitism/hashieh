import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import React, { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

import { canvasFixture } from './canvas-fixture.mjs';
import { createHost, fixture } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { uiFixture } from './ui-fixture.mjs';

test('Z01 changing workspaces expires return points and disabling one owner preserves its neighbor', async t => {
  const page = await uiFixture();
  const { window, document } = page;
  const dom = {
    window,
    document,
    HTMLElement: page.HTMLElement,
    Element: page.Element,
    MutationObserver: page.MutationObserver,
    getComputedStyle: page.getComputedStyle,
    location: window.location,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const before = Object.fromEntries(
    Object.keys(dom).map(name => [name, globalThis[name]])
  );
  Object.assign(globalThis, dom);
  const element = document.createElement('main');
  document.body.append(element);
  const root = createRoot(element);
  const globals = {
    ...page,
    React,
    location: window.location,
    navigator: window.navigator,
  };
  const host = createHost();
  const first = await canvasFixture();
  const second = await canvasFixture();
  t.after(async () => {
    await act(async () => root.unmount());
    host.binding.set();
    first.dispose();
    second.dispose();
    Object.assign(globalThis, before);
    page.dispose();
  });
  const { activate } = await loadModule(
    './fixtures/sidebar-lifecycle.mjs',
    globals
  );
  const { PluginSlot } = await loadModule('../src/slots.tsx', globals, {
    react: React,
    './runtime': { host, usePluginRevision: () => host.revision },
    './sidebar-tree': {},
    './sidebar-tree-view': { SidebarTrees: () => null },
  });
  const render = () =>
    root.render(createElement(PluginSlot, { id: 'app.sidebar' }));
  const owners = ['alpha', 'beta'];
  host.binding.set(first.workspace, 'note');
  await host.load(
    owners.map(name =>
      fixture(
        'org.example.' + name,
        {
          sdkVersion: '1.1.0',
          contributes: {
            slots: [
              {
                id: name + '.tools',
                title: name + ' tools',
                slot: 'app.sidebar',
              },
            ],
          },
        },
        { activate }
      )
    )
  );
  await host.start();
  for (const name of owners) await host.activate('org.example.' + name);
  await act(async () => render());
  const toolbars = () => [...element.querySelectorAll('[role=toolbar]')];
  const [alpha, beta] = toolbars();
  assert.deepEqual(
    toolbars().map(group => group.getAttribute('aria-label')),
    ['alpha tools', 'beta tools']
  );
  const [mark, back] = alpha.querySelectorAll('button');
  const states = window.sidebarProbes;
  mark.click();
  const other = { ...second.workspace, id: 'alternate' };
  await act(async () => {
    host.binding.set(other, 'note');
    render();
  });
  back.focus();
  back.click();
  assert.deepEqual(states.alpha.restores, [false]);
  assert.equal(document.activeElement, back);
  await act(async () => {
    await host.enable('org.example.beta', false);
    render();
  });
  assert.equal(beta.isConnected, false);
  assert.equal(toolbars().length, 1);
  assert.equal(toolbars()[0], alpha);
  assert.equal(states.beta.mounted, 1);
  assert.equal(states.beta.disposed, 1);
  states.beta.probeDetached();
  assert.equal(states.beta.actions, 0);
  assert.equal(document.activeElement, back);
  mark.click();
  back.focus();
  back.click();
  assert.deepEqual(states.alpha.restores, [false, true]);
  assert.equal(document.activeElement, mark);
  assert.equal(states.alpha.mounted, 1);
  assert.equal(states.alpha.disposed, 0);
  await act(async () => {
    await host.enable('org.example.alpha', false);
  });
  assert.equal(states.alpha.disposed, 1);
  assert.equal(host.slots.size, 0);
});
