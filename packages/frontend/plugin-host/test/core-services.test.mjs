import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';
import { BehaviorSubject } from 'rxjs';

import { createHost, fixture, id } from './host-fixture.mjs';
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

for (const platform of ['web', 'mobile']) {
  test(`an internals plugin resolves and overrides AFFiNE services on ${platform}`, async () => {
    const { coreServices } = app;
    let workspace;
    const host = createHost({
      platform,
      services: coreServices,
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
            retained = services;
            framework.configure(draft =>
              draft
                .scope(app.WorkspaceScope)
                .override(services.TagService, { plugin: true })
            );
          },
          activate: ctx => ctx,
        }
      ),
    ]);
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
    host.extensions.applyFramework(framework);
    const root = framework.provider();
    await host.start();
    const ctx = await host.activate(id);
    assert.equal(ctx.services, retained);
    for (const service of Object.values(ctx.services)) {
      assert.throws(() => ctx.framework.get(service), { code: 'unavailable' });
    }
    workspace = root.createScope(app.WorkspaceScope, {
      openOptions: { metadata: { id: 'notes', flavour: 'local' } },
      engineWorkerInitOptions: { local: {}, remotes: {} },
    });
    for (const [name, service] of Object.entries(ctx.services)) {
      const instance = ctx.framework.get(service);
      if (name === 'TagService') {
        assert.deepEqual(instance, { plugin: true });
      } else {
        assert(instance instanceof service, name);
      }
    }
    assert.throws(() => ctx.framework.get(ctx.services.Missing), {
      code: 'invalid',
    });
    workspace.dispose();
  });
}
