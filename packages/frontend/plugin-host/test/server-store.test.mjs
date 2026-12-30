import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { loadModule } from './load-module.mjs';
import { i18n } from './ui-fixture.mjs';

const cloud = '../../core/src/modules/cloud';

/** The offer on a page of `origin`. `account` is undefined in an app. */
async function offer(t, { origin, account, value = '', servers = [], lists }) {
  const { act, createElement } = await import('react');
  const window = new Window({ url: origin });
  const { document } = window;
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import('react-dom/client');
  const AuthService = Symbol('AuthService');
  const ServersService = Symbol('ServersService');
  const framework = {
    get(service) {
      assert.equal(service, ServersService);
      return {
        servers$: {
          value: servers.map(({ baseUrl, user }) => ({
            baseUrl,
            scope: {
              get(service) {
                assert.equal(service, AuthService);
                return { session: { account$: { value: user ?? null } } };
              },
            },
          })),
        },
      };
    },
  };
  const { ServerStore } = await loadModule(
    '../src/server-store.tsx',
    { location: window.location },
    {
      '@affine/i18n': { useI18n: () => i18n.I18n },
      '@toeverything/infra': { useFramework: () => framework },
      react: await import('react'),
      'react/jsx-runtime': await import('react/jsx-runtime'),
      [cloud]: { AuthService, ServersService },
    },
    {
      jsx: 'automatic',
      supported: { 'dynamic-import': false },
      plugins: [
        {
          name: 'cloud',
          setup: builder =>
            builder.onResolve({ filter: /modules\/cloud$/ }, ({ path }) => ({
              path,
              external: true,
            })),
        },
      ],
    }
  );
  const asked = [];
  const done = [];
  const server = {
    value,
    async offered(address) {
      asked.push(address);
      const answer = lists[address];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
    save: async address => void done.push(address),
  };
  const root = createRoot(document.body);
  t.after(async () => {
    await act(() => root.unmount());
    Object.assign(globalThis, previous);
    window.close();
  });
  await act(() =>
    root.render(
      createElement(ServerStore, {
        runtime: { account, server },
        busy: false,
        perform: operation => operation(),
        reload: async () => void done.push('reload'),
      })
    )
  );
  const buttons = [...document.querySelectorAll('button')];
  return { asked, done, buttons, press: button => act(() => button.click()) };
}

const names = buttons => buttons.map(button => button.textContent);

test('a page offers the catalog of its own server, and connects it when asked', async t => {
  const { asked, done, buttons, press } = await offer(t, {
    origin: 'https://notes.example.test/workspace/one',
    account: 'local',
    lists: {
      'https://notes.example.test': 'https://notes.example.test/plugins/',
    },
  });
  assert.deepEqual(asked, ['https://notes.example.test']);
  assert.deepEqual(names(buttons), ['Use the plugins of notes.example.test']);
  assert.deepEqual(done, []);
  await press(buttons[0]);
  assert.deepEqual(done, ['https://notes.example.test/plugins/', 'reload']);
});

test('an app offers only servers that it is signed in to and that have a catalog', async t => {
  const user = { id: 'anna' };
  const { asked, buttons } = await offer(t, {
    origin: 'https://localhost',
    servers: [
      { baseUrl: 'https://app.example.test' },
      { baseUrl: 'https://none.example.test', user },
      { baseUrl: 'https://down.example.test', user },
      { baseUrl: 'https://work.example.test', user },
    ],
    lists: {
      'https://app.example.test': 'https://app.example.test/plugins/',
      'https://down.example.test': new Error('Not reached'),
      'https://work.example.test': 'https://work.example.test/plugins/',
    },
  });
  assert(!asked.includes('https://app.example.test'));
  assert(!asked.includes('https://localhost'));
  assert.deepEqual(names(buttons), ['Use the plugins of work.example.test']);
});

test('who has a catalog already is not offered another one', async t => {
  const { asked, buttons } = await offer(t, {
    origin: 'https://notes.example.test',
    account: 'local',
    value: 'https://own.example.test/plugins/',
    lists: {},
  });
  assert.deepEqual(asked, []);
  assert.deepEqual(names(buttons), []);
});
