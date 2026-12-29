// Builds what @hashieh-ext/test-kit runs: the real extension host of this
// checkout and the parts of AFFiNE that it works on. A release puts the result
// into the package, so that plugin authors need no checkout.
//
//   node tools/extensions/bundle-test-host.mjs <directory of the kit>/dist
//
// Three CommonJS scripts and the app-owned isolated worker come out:
// - isolated-program.js evaluates bounded data in the test worker thread.
// - platform.cjs holds what a page loads once: the store, the app's note
//   collection and the shared modules of plugins. `deps` loads them on demand.
// - host.cjs holds the extension host. The kit runs it once for every editor,
//   with that editor's storage and network, and gives it `deps` to require.
// - undo.cjs holds the app's UndoManager. The kit has the Yjs of npm, which lacks
//   the repairs of Undo that the app has as a patch.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const checkoutOfThisFile = resolve(import.meta.dirname, '../..');
const host = 'packages/frontend/plugin-host';

/** What the kit and its hooks need from the host, per editor. */
const hostExports = `
export { Host } from './src/host';
export { accountStorage, discoverSources, setSourceEnabled, trustedServerKey } from './src/startup';
export { prepareAIEdit } from './src/ai-edits';
export { PluginError } from './src/errors';
export { sdkVersion } from './src/sdk-version';
export { canvasTools } from './src/canvas-native';
export { EditorBridge } from './src/editor';
export { MountPoint } from './src/mount';
export {
  readViewPath,
  viewTab,
  withHandle,
} from './src/view-registry';
export { Signal } from './src/lifetime';
`;

// The editor's side of selections and canvases, without its views.
const editorParts = `
export { BlockStdScope } from '@blocksuite/affine/std';
export { effects } from '@blocksuite/affine/std/effects';
export {
  BlockSelection,
  SurfaceSelection,
  TextSelection,
} from '@blocksuite/affine/std';
export { GfxControllerIdentifier } from '@blocksuite/affine/std/gfx';
`;
const canvasParts = `
export {
  EdgelessFrameManager,
  EdgelessFrameManagerIdentifier,
} from './blocksuite/affine/blocks/frame/src/frame-manager';
export { connectorWatcherExtension } from './blocksuite/affine/gfx/connector/src/connector-watcher';
export { EdgelessCRUDExtension } from '@blocksuite/affine/blocks/surface';
export { EditPropsStore } from '@blocksuite/affine/shared/services';
export { BaseTool, ToolController } from '@blocksuite/affine/std/gfx';
`;

const appParts = `
export { DefaultServerService } from './packages/frontend/core/src/modules/cloud/services/default-server';
export { WorkspaceServerService } from './packages/frontend/core/src/modules/cloud/services/workspace-server';
export { WorkspaceDBService } from './packages/frontend/core/src/modules/db/services/db';
export { DocsService } from './packages/frontend/core/src/modules/doc';
export { workspaceMetadataKey } from './packages/frontend/core/src/modules/workspace/metadata';
export { WorkspaceRepositoryService } from './packages/frontend/core/src/modules/workspace/services/repo';
export { WorkspaceService } from './packages/frontend/core/src/modules/workspace/services/workspace';
export { documentServices } from './packages/frontend/plugin-host/src/core-documents';
export { coreScopes, coreServices } from './packages/frontend/plugin-host/src/core-services';
export { organisationServices } from './packages/frontend/plugin-host/src/core-organisation';
export { coreUserData, userDataServices } from './packages/frontend/plugin-host/src/core-user-data';
export { configureCommonModules } from './packages/frontend/core/src/modules';
export { EditorSettingProvider } from './packages/frontend/core/src/modules/editor-setting/provider/editor-setting-provider';
export { configureLocalStorageStateStorageImpls } from './packages/frontend/core/src/modules/storage';
export { configureBrowserWorkbenchModule } from './packages/frontend/core/src/modules/workbench';
export { WorkspaceScope } from './packages/frontend/core/src/modules/workspace';
export { WorkspaceEngineService } from './packages/frontend/core/src/modules/workspace/services/engine';
export { Framework, LiveData } from '@toeverything/infra';
export { Observable } from 'rxjs';
`;

// What the app does for plugin data whether or not a host runs, see
// bootPluginHost. Once for each page.
const hookParts = `
import { transferHooks } from '@blocksuite/affine/store';
import {
  convertBlockData,
  duplicateBlockData,
  pasteBlockData,
  snapshotMiddleware,
} from './packages/frontend/plugin-host/src/snapshot';
import { removeBlockData } from './packages/frontend/plugin-host/src/records';
transferHooks.snapshots.add(snapshotMiddleware());
transferHooks.beforeReplace.add(convertBlockData);
transferHooks.afterCopy.add(duplicateBlockData);
transferHooks.afterRebuild.add(pasteBlockData);
transferHooks.beforeDelete.add(removeBlockData);
`;

/** What one page has once, for the host of every editor and for plugins. */
const platformFiles = {
  workspace: 'packages/frontend/core/src/modules/workspace/impls/workspace.ts',
  shared: `${host}/src/shared.ts`,
  moduleVersions: `${host}/src/module-versions.ts`,
  databaseViews: `${host}/src/database-views.ts`,
};
const platformPackages = { awareness: 'y-protocols/awareness.js' };
const platformSources = {
  app: appParts,
  canvas: canvasParts,
  editor: editorParts,
  hooks: hookParts,
};

// The app's store manager adds the host that runs in the app. The kit runs its
// own hosts and gives every store the extensions of their plugins.
// CommonJS, so that the app's views may import names that they only draw with.
const appHost = `
module.exports.PluginStoreBridge = class PluginStoreBridge {
  name = 'test-kit';
  setup() {}
};
module.exports.pluginSchemas = () => [];
`;

const assetFile =
  /\.(?:css|png|jpe?g|svg|gif|webp|zip|wasm|woff2?|md|txt)(?:\?[a-z]+)?(?:\.[jt]s)?$/;

/** Nothing is drawn in a test, so styles and pictures only need to load. */
const appAssets = {
  name: 'app-assets',
  setup(build) {
    build.onResolve({ filter: assetFile }, ({ path }) => ({
      path,
      namespace: 'asset',
    }));
    build.onLoad({ filter: /.*/, namespace: 'asset' }, () => ({
      contents: `const asset = new Proxy(() => '', {
        get: (_, key) =>
          typeof key === 'symbol' || key === '__esModule' ? undefined : asset,
      });
      module.exports = asset;`,
    }));
    // Plugins see one language in a test. The others are megabytes.
    build.onLoad(
      { filter: /[\\/]i18n[\\/]src[\\/]resources[\\/][^\\/]+\.json$/ },
      ({ path }) =>
        path.endsWith('en.json')
          ? undefined
          : { contents: '{}', loader: 'json' }
    );
  },
};

/** The values that the web build of the app has for these. */
const buildConfig = {
  appBuildType: 'stable',
  enablePlugins: true,
  isAndroid: false,
  isElectron: false,
  isIOS: false,
  isMobileEdition: false,
  isMobileWeb: false,
  isNative: false,
  isSelfHosted: true,
  isWeb: true,
  debug: false,
};

/**
 * Everything that Yjs exports comes from the installed Yjs, so that the notes of
 * the host, plugins and tests have one set of classes. The rest comes from the
 * sources of the patched one.
 */
const patchedUndo = directory => ({
  name: 'patched-undo',
  setup(build) {
    const read = name => readFile(join(directory, 'src', name), 'utf8');
    build.onResolve({ filter: /\/internals\.js$/ }, () => ({
      path: 'internals',
      namespace: 'yjs',
      sideEffects: false,
    }));
    build.onLoad({ filter: /.*/, namespace: 'yjs' }, async () => {
      const [, list] = /export \{([^}]*)\}/.exec(await read('index.js'));
      const names = list
        .split(',')
        .map(name => name.trim().split(' as ').reverse().join(' as '));
      return {
        contents: `export {${names}} from 'yjs';\n${await read('internals.js')}`,
        resolveDir: join(directory, 'src'),
      };
    });
    // Its functions make items, with the class beside them.
    build.onLoad({ filter: /[\\/]structs[\\/]Item\.js$/ }, async () => {
      const [before, after] = (await read('structs/Item.js')).split(
        'export class Item '
      );
      return {
        contents: `import { Item } from 'yjs';\n${before}class PatchedItem ${after}`,
        resolveDir: join(directory, 'src/structs'),
      };
    });
  },
});

export async function bundleTestHost(checkout = checkoutOfThisFile) {
  const root = resolve(checkout);
  const require = createRequire(join(root, 'package.json'));
  const { build } = require('esbuild');
  const common = {
    absWorkingDir: root,
    bundle: true,
    write: false,
    format: 'cjs',
    // Lit then needs no page to load. With one, it works as in a browser.
    platform: 'node',
    target: 'es2022',
    logLevel: 'silent',
    minifySyntax: true,
    minifyWhitespace: true,
    minifyIdentifiers: true,
    // Error messages and `framework.get(Class)` need the names.
    keepNames: true,
    define: {
      BUILD_CONFIG: '__affineBuild',
      'process.env.NODE_ENV': '"production"',
    },
    banner: { js: `var __affineBuild=${JSON.stringify(buildConfig)};` },
  };
  const key = path =>
    isAbsolute(path) ? relative(root, path).split(sep).join('/') : path;

  // The host shares every package with the platform, so that a note, a text or
  // an error has one class for both and for plugins.
  const shared = new Map();
  const external = {
    name: 'share-with-platform',
    setup(builder) {
      builder.onResolve({ filter: /^[^./]/ }, async args => {
        if (args.pluginData === 'resolving' || isAbsolute(args.path)) {
          return;
        }
        if (args.path === 'yjs') {
          return { path: 'yjs', external: true };
        }
        const found = await builder.resolve(args.path, {
          kind: args.kind,
          importer: args.importer,
          resolveDir: args.resolveDir,
          pluginData: 'resolving',
        });
        if (
          found.errors.length ||
          found.external ||
          found.namespace !== 'file'
        ) {
          return found.errors.length ? { errors: found.errors } : undefined;
        }
        const id = key(found.path);
        shared.set(id, found.path);
        return { path: id, external: true };
      });
    },
  };
  const hostBuild = await build({
    ...common,
    stdin: {
      contents: hostExports,
      resolveDir: join(root, host),
      sourcefile: 'test-host.ts',
      loader: 'ts',
    },
    plugins: [appAssets, external],
  });

  const getter = (name, id) =>
    `get ${name}(){return require(${JSON.stringify(id)})}`;
  const entry = Object.entries(platformFiles)
    .map(([name, path]) => getter(name, join(root, path)))
    .concat(
      Object.entries(platformPackages).map(([name, id]) => getter(name, id)),
      Object.keys(platformSources).map(name => getter(name, 'kit:' + name))
    )
    .concat(
      `deps:{${[...shared]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
          ([id, path]) =>
            `${JSON.stringify(id)}:()=>require(${JSON.stringify(path)})`
        )
        .join(',')}}`
    )
    .join(',');
  const platformBuild = await build({
    ...common,
    stdin: {
      contents: `module.exports={${entry}};`,
      resolveDir: join(root, host),
      sourcefile: 'test-platform.js',
      loader: 'js',
    },
    external: ['yjs', 'lottie-web', 'happy-dom'],
    plugins: [
      {
        name: 'app-host',
        setup(builder) {
          builder.onResolve({ filter: /^@affine-ext\/host$/ }, () => ({
            path: 'app-host',
            namespace: 'app-host',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'app-host' }, () => ({
            contents: appHost,
            loader: 'js',
          }));
          builder.onResolve({ filter: /^kit:/ }, ({ path }) => ({
            path: path.slice(4),
            namespace: 'kit',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'kit' }, ({ path }) => ({
            contents: platformSources[path],
            resolveDir: root,
            loader: 'js',
          }));
        },
      },
      appAssets,
    ],
  });

  const hostRequire = createRequire(join(root, host, 'package.json'));
  const yjsPackage = hostRequire.resolve('yjs/package.json');
  const yjsDirectory = dirname(yjsPackage);
  const undoBuild = await build({
    ...common,
    stdin: {
      contents: `export { UndoManager } from './src/utils/UndoManager.js';`,
      resolveDir: yjsDirectory,
      sourcefile: 'test-undo.js',
      loader: 'js',
    },
    external: ['yjs'],
    plugins: [patchedUndo(yjsDirectory)],
  });

  const workerBuild = await build({
    absWorkingDir: root,
    entryPoints: [join(root, host, 'src/isolated-program.worker.ts')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    logLevel: 'silent',
  });

  const scripts = {
    'isolated-program.js': workerBuild.outputFiles[0].contents,
    'platform.cjs': platformBuild.outputFiles[0].contents,
    'host.cjs': hostBuild.outputFiles[0].contents,
    'undo.cjs': undoBuild.outputFiles[0].contents,
  };
  const { version } = JSON.parse(
    await readFile(join(root, 'package.json'), 'utf8')
  );
  const { version: yjs } = hostRequire(yjsPackage);
  return {
    scripts,
    info: {
      affine: version,
      yjs,
      sha256: Object.fromEntries(
        Object.entries(scripts).map(([name, bytes]) => [
          name,
          createHash('sha256').update(bytes).digest('hex'),
        ])
      ),
    },
  };
}

export async function writeTestHost(directory, checkout) {
  const { scripts, info } = await bundleTestHost(checkout);
  await mkdir(directory, { recursive: true });
  for (const [name, bytes] of Object.entries(scripts)) {
    await writeFile(join(directory, name), bytes);
  }
  await writeFile(
    join(directory, 'host.json'),
    JSON.stringify(info, null, 2) + '\n'
  );
  return info;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const directory = process.argv[2];
  if (!directory) {
    console.error('Usage: bundle-test-host.mjs <directory>');
    process.exit(2);
  }
  const info = await writeTestHost(resolve(directory));
  console.log(JSON.stringify(info));
}
