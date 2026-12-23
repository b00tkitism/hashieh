import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';
import { BehaviorSubject } from 'rxjs';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const window = new Window({ url: 'https://example.test' });
for (const key of Object.getOwnPropertyNames(window)) {
  if (!(key in globalThis)) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: window[key],
    });
  }
}
// Nothing is drawn here, so styles and pictures only need to load.
const assets = {
  name: 'app-assets',
  setup(builder) {
    builder.onResolve(
      {
        filter:
          /\.(?:css|png|jpe?g|svg|gif|webp|zip|wasm|woff2?|md)(?:\.[jt]s)?$/,
      },
      ({ path }) => ({ path, namespace: 'asset' })
    );
    builder.onLoad({ filter: /.*/, namespace: 'asset' }, () => ({
      contents: `const asset = new Proxy(() => '', {
        get: (_, key) =>
          typeof key === 'symbol' || key === '__esModule' ? undefined : asset,
      });
      module.exports = asset;`,
    }));
  },
};
const app = await loadModule(
  './core-services.ts',
  // An open channel would keep this process running.
  {
    BroadcastChannel: class extends EventTarget {
      postMessage() {}
    },
  },
  // Draws on a canvas while it loads.
  { 'lottie-web': {} },
  {
    plugins: [assets],
    define: { BUILD_CONFIG: '{}' },
    logLevel: 'error',
    target: 'es2022',
  }
);

class PagesOfPlugin extends app.Service {
  constructor(docs) {
    super();
    this.docs = docs;
  }
}

test('a failed lookup has a code, whatever the framework throws', async () => {
  const framework = new app.Framework();
  class Absent extends app.Service {}
  class Incomplete extends app.Service {}
  class Broken extends app.Service {
    constructor() {
      super();
      throw new TypeError('no such setting');
    }
  }
  class Loop extends app.Service {}
  const Named = app.createIdentifier('Named');
  framework
    .service(Incomplete, [Absent])
    .service(Broken)
    .service(Loop, [Loop])
    .impl(Named, { named: true });
  const provider = framework.provider();
  const host = createHost({ service: key => provider.getOptional(key) });
  await host.load([
    fixture(
      id,
      { tier: 'internals', engines: { affine: '~0.27.5' } },
      { activate: ctx => ctx }
    ),
  ]);
  await host.start();
  const { get } = (await host.activate(id)).framework;
  assert.deepEqual(get(Named), { named: true });
  for (const key of [
    undefined,
    null,
    0,
    'DocsService',
    {},
    class {},
    () => {},
  ]) {
    assert.throws(() => get(key), { name: 'PluginError', code: 'invalid' });
  }
  assert.throws(() => get(Absent), { code: 'unavailable' });
  for (const [service, message] of [
    [Incomplete, /Missing dependency \[Absent/],
    [Broken, /no such setting/],
    [Loop, /circular dependency/],
  ]) {
    assert.throws(
      () => get(service),
      error => {
        assert.equal(error.name, 'PluginError');
        assert.equal(error.code, 'unavailable');
        assert.match(error.message, message);
        assert(error.cause instanceof Error);
        return true;
      }
    );
  }
});

// The app's graph, as the clients build it before they apply the plugins.
function configureApp(platform) {
  const framework = new app.Framework();
  app.configureCommonModules(framework);
  app.configureBrowserWorkbenchModule(framework);
  app.configureLocalStorageStateStorageImpls(framework);
  if (platform === 'mobile') {
    app.configureMobileModules(framework);
  }
  // Settings, storage and sync need a server or a worker. Nothing here reads
  // a note.
  framework.override(app.EditorSettingProvider, {
    watchAll: () => new BehaviorSubject({}),
  });
  framework.scope(app.WorkspaceScope).override(app.WorkspaceEngineService, {
    engine: {
      doc: {
        connectDoc() {},
        addPriority: () => () => {},
        docState$: () => new BehaviorSubject({ ready: true }),
      },
      indexer: { docTitles$: new BehaviorSubject({}) },
      blob: {
        registerSource: async () => {},
        unregisterSource: async () => {},
      },
      canGracefulStop: true,
    },
  });
  return framework;
}
const openWorkspace = root =>
  root.createScope(app.WorkspaceScope, {
    openOptions: { metadata: { id: 'notes', flavour: 'local' } },
    engineWorkerInitOptions: { local: {}, remotes: {} },
  });

/** Applies one plugin per hook to the app's graph. */
async function applyPlugins(hooks, platform = 'web') {
  const host = createHost({
    platform,
    services: app.coreServices,
    scopes: app.coreScopes,
  });
  const ids = hooks.map((_, index) => `org.example.plugin${index}`);
  await host.load(
    hooks.map((hook, index) =>
      fixture(
        ids[index],
        {
          tier: 'internals',
          engines: { affine: '~0.27.5' },
          platforms: [platform],
        },
        {
          configure: ({ framework, services }) =>
            framework.configure(draft =>
              hook(draft, { ...framework.scopes, ...services })
            ),
        }
      )
    )
  );
  const framework = configureApp(platform);
  host.extensions.applyFramework(framework);
  return { framework, entries: ids.map(key => host.entries.get(key)) };
}

for (const platform of ['web', 'mobile']) {
  test(`a plugin can replace each AFFiNE service on ${platform}`, async () => {
    const names = Object.keys(app.coreServices);
    const { framework, entries } = await applyPlugins(
      names.map(name => (draft, core) => {
        draft.scope(core.WorkspaceScope).override(core[name], { name });
      }),
      platform
    );
    const workspace = openWorkspace(framework.provider());
    for (const [index, name] of names.entries()) {
      assert.equal(entries[index].status, 'configured', entries[index].reason);
      assert.deepEqual(workspace.get(app.coreServices[name]), { name });
    }
    workspace.dispose();
  });
}

test('a service or scope in a place that the app does not use fails the plugin', async () => {
  class Mine extends app.Service {}
  class OwnScope extends app.Scope {}
  const service = /TagService belongs to a workspace.*scopes\.WorkspaceScope/;
  const page = /DocScope.*draft\.scope\(WorkspaceScope\)\.scope\(DocScope\)/;
  const cases = [
    [(d, c) => d.override(c.TagService, {}), service],
    [(d, c) => d.service(c.TagService), service],
    [(d, c) => d.scope(c.DocScope).override(c.TagService, {}), service],
    [
      (d, c) =>
        d.scope(c.WorkspaceScope).scope(c.DocScope).override(c.TagService, {}),
      service,
    ],
    [(d, c) => d.scope(OwnScope).override(c.TagService, {}), service],
    [(d, c) => d.scope(c.DocScope).service(Mine), page],
    [(d, c) => d.scope(OwnScope).scope(c.DocScope).service(Mine), page],
    [
      (d, c) => d.scope(c.DocScope).scope(c.WorkspaceScope).service(Mine),
      /draft\.scope\(WorkspaceScope\)/,
    ],
    // The app has this one already.
    [
      (d, c) => d.scope(c.WorkspaceScope).service(c.WorkbenchService),
      /WorkbenchService.* already exists/,
    ],
  ];
  const { framework, entries } = await applyPlugins(
    cases.map(([hook]) => hook)
  );
  for (const [index, [hook, reason]] of cases.entries()) {
    assert.equal(entries[index].status, 'failed', String(hook));
    assert.match(entries[index].reason, reason, String(hook));
  }
  // The app starts without them.
  const workspace = openWorkspace(framework.provider());
  const { TagService } = app.coreServices;
  assert(workspace.get(TagService) instanceof TagService);
  workspace.dispose();
  // A plugin may open a scope of its own.
  const own = await applyPlugins([
    d => d.scope(OwnScope).service(Mine),
    (d, c) => d.scope(c.WorkspaceScope).scope(OwnScope).service(Mine),
    (d, c) => d.scope(c.WorkspaceScope).scope(c.DocScope).service(Mine),
  ]);
  for (const { status, reason } of own.entries) {
    assert.equal(status, 'configured', reason);
  }
});

test('a service in a scope starts when something first asks for it', async () => {
  const log = [];
  class Mine extends app.Service {
    constructor() {
      super();
      log.push('start');
    }
    dispose() {
      super.dispose();
      log.push('end');
    }
  }
  const { framework } = await applyPlugins([
    (draft, core) => draft.scope(core.WorkspaceScope).service(Mine),
  ]);
  const workspace = openWorkspace(framework.provider());
  assert.deepEqual(log, []);
  assert.equal(workspace.get(Mine), workspace.get(Mine));
  assert.deepEqual(log, ['start']);
  workspace.dispose();
  assert.deepEqual(log, ['start', 'end']);
});

for (const platform of ['web', 'mobile']) {
  test(`an internals plugin resolves and overrides AFFiNE services on ${platform}`, async () => {
    const { coreServices, coreScopes } = app;
    let workspace;
    const host = createHost({
      platform,
      services: coreServices,
      scopes: coreScopes,
      service: identifier => (workspace ?? root).getOptional(identifier),
    });
    let retained;
    await host.load([
      fixture(
        id,
        {
          tier: 'internals',
          engines: { affine: '~0.27.5' },
          platforms: [platform],
        },
        {
          configure({ framework, services }) {
            const { WorkspaceScope } = framework.scopes;
            retained = services;
            framework.configure(draft =>
              draft
                .scope(WorkspaceScope)
                .override(services.TagService, { plugin: true })
                .service(PagesOfPlugin, [services.DocsService])
            );
          },
          activate: ctx => ctx,
        }
      ),
      // The app has none of its services outside a workspace, and would keep
      // using its own.
      fixture(
        dependencyId,
        {
          tier: 'internals',
          engines: { affine: '~0.27.5' },
          platforms: [platform],
        },
        {
          configure({ framework, services }) {
            framework.configure(draft =>
              draft.override(services.JournalService, { plugin: true })
            );
          },
        }
      ),
    ]);
    const framework = configureApp(platform);
    host.extensions.applyFramework(framework);
    const misplaced = host.entries.get(dependencyId);
    assert.equal(misplaced.status, 'failed');
    assert.match(
      misplaced.reason,
      /JournalService belongs to a workspace.*scopes\.WorkspaceScope/
    );
    const root = framework.provider();
    await host.start();
    const ctx = await host.activate(id);
    assert.equal(ctx.services, retained);
    for (const service of Object.values(ctx.services)) {
      assert.throws(() => ctx.framework.get(service), { code: 'unavailable' });
    }
    workspace = openWorkspace(root);
    for (const [name, service] of Object.entries(ctx.services)) {
      const instance = ctx.framework.get(service);
      if (name === 'TagService') {
        assert.deepEqual(instance, { plugin: true });
      } else {
        assert(instance instanceof service, name);
      }
    }
    assert.equal(
      ctx.framework.get(PagesOfPlugin).docs,
      ctx.framework.get(ctx.services.DocsService)
    );
    workspace.dispose();
  });
}
