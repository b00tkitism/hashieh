import 'fake-indexeddb/auto';

import { MessageChannel } from 'node:worker_threads';

import { Window } from 'happy-dom';
import { BehaviorSubject } from 'rxjs';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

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
globalThis.testBuild = { appBuildType: 'stable', enablePlugins: true };
export const app = await loadModule(
  './app-documents.ts',
  {
    // An open channel or a timer would keep this process running.
    BroadcastChannel: class extends EventTarget {
      postMessage() {}
      close() {}
    },
    setTimeout: (...args) => setTimeout(...args).unref(),
    setInterval: (...args) => setInterval(...args).unref(),
  },
  // Draws on a canvas while it loads.
  { 'lottie-web': {} },
  {
    plugins: [assets],
    // Tests choose the platform.
    define: { BUILD_CONFIG: 'globalThis.testBuild' },
    logLevel: 'error',
    target: 'es2022',
  }
);

// The host and the notes share one copy of the store, as they do in the app.
const store = '@blocksuite/affine/store';
const { Host } = await loadModule(
  '../src/host.ts',
  {
    // A busy computer takes longer than half a minute to save many notes.
    setTimeout: (run, ms, ...args) =>
      setTimeout(run, ms === 30_000 ? 600_000 : ms, ...args),
  },
  { [store]: app.modules[store] },
  { define: { BUILD_CONFIG: 'globalThis.testBuild' } }
);

/** The store that the app keeps in a worker. */
function openStore(t, name) {
  const { port1, port2 } = new MessageChannel();
  const options = { id: name, flavour: 'local', type: 'workspace' };
  const consumer = new app.StoreConsumer(
    [app.IndexedDBDocStorage, app.IndexedDBDocSyncStorage],
    {
      local: {
        doc: { name: 'IndexedDBDocStorage', opts: options },
        docSync: { name: 'IndexedDBDocSyncStorage', opts: options },
      },
      remotes: {},
    }
  );
  consumer.bindConsumer(new app.OpConsumer(port1));
  const { docFrontend } = new app.StoreClient(new app.OpClient(port2));
  docFrontend.start();
  t.after(async () => {
    docFrontend.stop();
    await consumer.destroy();
    port1.close();
    port2.close();
  });
  return docFrontend;
}

let count = 0;

/**
 * A plugin in the app's own workspace, without its views. The same `name`
 * opens the same storage again, and `from` is another device of the user.
 */
export async function openWorkspace(
  t,
  {
    name = `notes-${count++}`,
    manifest = { capabilities: ['workspace.write'] },
    plugin = { activate: ctx => ctx },
    engine = {},
    modules = {},
    databases,
    from,
    openOptions = {},
    configure,
    hostOptions,
    hostClass = Host,
    settingsProvider,
    settingsSchema,
  } = {}
) {
  const doc = openStore(t, name);
  const framework = new app.Framework();
  app.configureCommonModules(framework);
  app.configureBrowserWorkbenchModule(framework);
  app.configureLocalStorageStateStorageImpls(framework);
  framework.override(
    app.EditorSettingProvider,
    settingsProvider ?? {
      watchAll: () => new BehaviorSubject({}),
    }
  );
  framework.scope(app.WorkspaceScope).override(app.WorkspaceEngineService, {
    engine: {
      doc,
      usesWorkspaceState: false,
      indexer: {
        docTitles$: new BehaviorSubject({}),
        addPriority: () => () => {},
      },
      awareness: { connectAwareness() {} },
      blob: {
        registerSource: async () => {},
        unregisterSource: async () => {},
      },
      canGracefulStop: true,
      ...engine,
    },
  });
  configure?.(framework);
  const root = framework.provider();
  const metadata = { id: name, flavour: 'local' };
  const scope = root.createScope(app.WorkspaceScope, {
    openOptions: { metadata, ...openOptions },
    engineWorkerInitOptions: { local: {}, remotes: {} },
  });
  const { workspace } = scope.get(app.WorkspaceService);
  const { pool } = root.get(app.WorkspaceRepositoryService);
  const reference = pool.put(app.workspaceMetadataKey(metadata), workspace);
  const { docCollection, rootYDoc } = workspace;
  await doc.waitForDocLoaded(rootYDoc.guid);
  if (from) {
    // Devices share the note list that the first one made.
    const update = Y.encodeStateAsUpdate(from.workspace.rootYDoc);
    Y.applyUpdate(rootYDoc, update, 'nbstore-frontend');
  }
  docCollection.meta.initialize();

  const host = createHost({ modules, databases, ...hostOptions }, hostClass);
  host.binding.documents = app.documentServices();
  host.binding.permission = async () => true;
  host.binding.docPermission = async () => () => true;
  await host.load([
    {
      ...fixture(id, manifest, plugin),
      ...(settingsSchema && { schema: settingsSchema }),
    },
  ]);
  await host.start();
  host.binding.set(workspace);
  const ctx = await host.activate(id);
  t.after(() => host.binding.set());
  const events = [];
  if (ctx?.docs) {
    ctx.docs.onDidChange({ id: name }, event => events.push(event));
  }
  return {
    ctx,
    host,
    workspace,
    scope,
    root,
    reference,
    pool,
    ws: { id: name },
    engine: doc,
    events,
    take: () => events.splice(0),
    /** The documents that hold metadata, as they reach another device. */
    metadata: () => [
      workspace.rootYDoc,
      ...scope.get(app.WorkspaceDBService).tableDocs.values(),
    ],
    text: key =>
      workspace.docCollection.docs.get(key)?.spaceDoc.getMap('blocks'),
  };
}

/** Bring two devices to the same state, whatever either did meanwhile. */
export function sync(a, b) {
  const others = new Map(b.metadata().map(doc => [doc.guid, doc]));
  for (const doc of a.metadata()) {
    const other =
      doc === a.workspace.rootYDoc
        ? b.workspace.rootYDoc
        : others.get(doc.guid);
    const forth = Y.encodeStateAsUpdate(doc);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other), 'nbstore-frontend');
    Y.applyUpdate(other, forth, 'nbstore-frontend');
  }
}
