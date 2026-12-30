import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

import ts from 'typescript';

import { loadModule } from './load-module.mjs';

test('browser sync workers follow the deployed revision even when the app version stays fixed', async () => {
  const dataset = { version: '359f54eb7' };
  const BUILD_CONFIG = {
    appVersion: '0.27.5',
    isWeb: true,
    isMobileWeb: false,
  };
  const { getWorkerUrl } = await loadModule(
    '../../../common/env/src/worker.ts',
    {
      environment: { subPath: '/notes/' },
      document: { getElementById: id => (id === 'app' ? { dataset } : null) },
      BUILD_CONFIG,
    }
  );
  const url = '/notes/js/nbstore-0.27.5.worker.js';
  assert.equal(getWorkerUrl('nbstore'), `${url}?build=359f54eb7`);
  BUILD_CONFIG.isWeb = false;
  BUILD_CONFIG.isMobileWeb = true;
  dataset.version = '599d86e69';
  assert.equal(getWorkerUrl('nbstore'), `${url}?build=599d86e69`);
  BUILD_CONFIG.isMobileWeb = false;
  assert.equal(getWorkerUrl('nbstore'), url);
  BUILD_CONFIG.isWeb = true;
  delete dataset.version;
  assert.equal(getWorkerUrl('nbstore'), url);
});

const seams = {
  'core/src/blocksuite/manager/view.ts': ['PluginViewBridge'],
  'core/src/blocksuite/manager/store.ts': ['PluginStoreBridge'],
  'core/src/commands/registry/command.ts': ['commandInvoked'],
  'core/src/modules/workspace/global-schema.ts': ['pluginSchemas'],
  'core/src/modules/doc/services/docs.ts': ['snapshots'],
  'core/src/desktop/dialogs/import/commit-service.ts': ['snapshots'],
  'core/src/desktop/pages/workspace/index.tsx': ['usePluginWorkspace'],
  'core/src/mobile/pages/workspace/layout.tsx': ['usePluginWorkspace'],
  'core/src/blocksuite/block-suite-editor/blocksuite-editor.tsx': [
    'useEditorRevision',
  ],
  'core/src/modules/dialogs/constant.ts': ['plugin:'],
  'core/src/desktop/dialogs/setting/general-setting/index.tsx': [
    'PluginSettings',
    'usePluginSettingsTabs',
    'usePluginUpdateCount',
  ],
  'core/src/desktop/pages/workspace/detail-page/detail-page.tsx': [
    'PluginDocument',
    'PluginSidebarTabs',
  ],
  'core/src/desktop/pages/workspace/detail-page/tabs/plugins.tsx': [
    'usePluginPanels',
    'usePluginDocId',
    'PluginPanel',
  ],
  'core/src/desktop/workbench-router.ts': ['/plugin/:pluginId/:viewId/*'],
  'core/src/mobile/workbench-router.ts': ['/plugin/:pluginId/:viewId/*'],
  'core/src/components/plugin-view/index.tsx': [
    'PluginView',
    'usePluginViewInfo',
    'readPluginViewPath',
    'blockViewNavigation',
  ],
  'core/src/modules/workbench/view/browser-adapter.ts': [
    'blockBrowserNavigation',
    'useBlocker',
  ],
  'core/src/modules/workbench/entities/workbench.ts': ['blockViewClose'],
  'core/src/mobile/pages/workspace/workbench-root.tsx': ['backInBrowser'],
  'core/src/components/plugin-menu/index.tsx': ['usePluginMenu'],
  'core/src/desktop/pages/workspace/share/share-page.tsx': [
    'usePluginWorkspace',
    'PluginDocument',
  ],
  'core/src/components/root-app-sidebar/index.tsx': [
    'PluginSlot',
    'app.sidebar',
  ],
  'core/src/modules/workspace/services/transform.ts': ['copyPluginData'],
  'core/src/modules/workspace/services/destroy.ts': ['deletePluginData'],
  'apps/electron/src/main/windows-manager/unsaved-work.ts': ['flushPluginWork'],
  'apps/electron/src/main/windows-manager/main-window.ts': ['flushPluginWork'],
  'apps/electron/src/main/windows-manager/tab-views.ts': ['flushPluginWork'],
  'apps/electron/src/main/cleanup.ts': ['flushPluginWork'],
  'apps/electron/src/main/index.ts': ['checkPluginSafeMode'],
  'apps/electron/src/main/deep-link.ts': [
    'isPluginAddress',
    'receivePluginCallback',
  ],
  'apps/electron/src/main/handlers.ts': ['pluginHandlers'],
  'apps/electron/src/preload/bootstrap.ts': [
    'pluginPreload',
    '__takePluginHost',
  ],
  'core/src/modules/pdf/views/page-renderer.tsx': [
    'PluginSlot',
    'viewer.pdf.overlay',
  ],
  '../common/nbstore/src/sync/indexer/index.ts': ['createPluginIndex'],
  'core/src/mobile/dialogs/setting/index.tsx': ['PluginSettings'],
  'core/src/mobile/components/plugin-sheet.tsx': ['MobilePluginSheet'],
  'core/src/mobile/pages/workspace/detail/mobile-detail-page.tsx': [
    'PluginDocument',
  ],
  '../../blocksuite/affine/widgets/linked-doc/src/transformers/zip.ts': [
    'snapshots',
  ],
  '../../blocksuite/framework/store/src/model/store/crud.ts': ['beforeDelete'],
  'core/src/components/affine/page-history-modal/data.ts': ['ext:'],
  '../../blocksuite/framework/store/src/transfer-hooks.ts': [
    'beforeReplace',
    'afterCopy',
    'beforeTextSplit',
  ],
  'plugin-host/src/runtime.tsx': [
    'beforeReplace',
    'afterCopy',
    'afterRebuild',
    'beforeTextSplit',
  ],
  'core/src/modules/peek-view/view/doc-preview/doc-peek-view.tsx': [
    'PluginDocument',
  ],
  'core/src/commands/registry/registry.ts': ['skipRegister'],
  // Plugins see the note in the active pane, also when only keys were used.
  'core/src/modules/workbench/view/workbench-root.tsx': ['watchUse'],
  // editor.ts adds plugin commands to the menus under these names.
  '../../blocksuite/affine/shared/src/services/toolbar-service/registry.ts': [
    'AffineToolbarModuleIdentifier',
  ],
  '../../blocksuite/affine/widgets/toolbar/src/utils.ts': ['custom:affine:*'],
  '../../blocksuite/affine/widgets/slash-menu/src/consts.ts': [
    'affine-slash-menu-widget',
  ],
  '../../blocksuite/affine/widgets/slash-menu/src/extensions.ts': [
    'AFFINE_SLASH_MENU_WIDGET',
  ],
  '../../blocksuite/affine/blocks/root/src/clipboard/image-metadata.ts': [
    'afterRebuild',
  ],
  '../../blocksuite/framework/store/src/transformer/type.ts': ['pluginData'],
  '../../blocksuite/affine/shared/src/adapters/middlewares/paste.ts': [
    'afterRebuild',
  ],
  '../../blocksuite/affine/shared/src/adapters/middlewares/copy.ts': [
    'pluginData',
  ],
  '../../blocksuite/affine/blocks/root/src/edgeless/clipboard/command.ts': [
    'afterRebuild',
  ],
  '../../blocksuite/affine/blocks/root/src/edgeless/clipboard/clipboard.ts': [
    'pluginData',
  ],
  '../../blocksuite/affine/blocks/root/src/edgeless/configs/toolbar/render-linked-doc.ts':
    ['snapshots', 'afterRebuild'],
  '../../blocksuite/framework/std/src/gfx/model/surface/surface-model.ts': [
    'createElementData',
  ],
};
// What ctx.canvas reads and writes. canvas-native.test.mjs runs the models.
for (const [file, names] of Object.entries({
  'affine/blocks/root/src/effects.ts': ['affine-edgeless-root'],
  'affine/blocks/frame/src/frame-manager.ts': [
    '_isPlaced',
    'getFrameFromPoint',
  ],
  'affine/model/src/blocks/frame/frame-model.ts': [
    'childElementIds',
    'presentationIndex',
  ],
  'affine/blocks/surface/src/surface-model.ts': ['getConnectors'],
  'affine/gfx/connector/src/connector-manager.ts': [
    'ConnectorPathGenerator',
    'updatePath',
  ],
  'framework/std/src/gfx/layer.ts': ['generateIndex'],
  'framework/std/src/inline/services/render.ts': ['externalEdit'],
  'framework/std/src/utils/fractional-indexing.ts': ['generateKeyBetweenV2'],
})) {
  seams['../../blocksuite/' + file] = names;
}
for (const file of [
  'blocks/root/src/edgeless/clipboard/utils.ts',
  'blocks/root/src/edgeless/utils/clone-utils.ts',
  'widgets/drag-handle/src/watchers/drag-event-watcher.ts',
]) {
  seams['../../blocksuite/affine/' + file] = ['snapshots'];
}
// Every command that gives a block a new type, and so a new ID.
for (const file of [
  'shared/src/utils/model/transform-model.ts',
  'shared/src/utils/model/list.ts',
  'shared/src/utils/model/merge-to-code-model.ts',
  'blocks/note/src/commands/block-type.ts',
  'blocks/list/src/commands/list-to-paragraph.ts',
  'blocks/list/src/commands/split-list.ts',
  'blocks/list/src/markdown.ts',
  'blocks/paragraph/src/markdown.ts',
  'blocks/code/src/markdown.ts',
  'blocks/bookmark/src/configs/toolbar.ts',
  'blocks/embed/src/configs/toolbar.ts',
  'blocks/embed/src/embed-iframe-block/configs/toolbar.ts',
  'blocks/embed-doc/src/embed-linked-doc-block/embed-linked-doc-block.ts',
  'blocks/embed-doc/src/embed-linked-doc-block/embed-edgeless-linked-doc-block.ts',
  'blocks/embed-doc/src/embed-synced-doc-block/embed-synced-doc-block.ts',
  'blocks/embed-doc/src/embed-synced-doc-block/embed-edgeless-synced-doc-block.ts',
  'blocks/embed/src/embed-iframe-block/components/embed-iframe-link-input-base.ts',
  'inlines/link/src/link-node/configs/toolbar.ts',
  'inlines/reference/src/reference-node/configs/toolbar.ts',
]) {
  seams['../../blocksuite/affine/' + file] = ['deleteReplacedBlocks'];
}
for (const file of [
  'blocks/paragraph/src/commands/split-paragraph.ts',
  'blocks/paragraph/src/paragraph-keymap.ts',
  'blocks/list/src/commands/split-list.ts',
  'blocks/callout/src/commands/split-callout.ts',
]) {
  const key = '../../blocksuite/affine/' + file;
  seams[key] = [...(seams[key] ?? []), 'captureTextSplit'];
}
// Every command that joins the text of a block to another block.
for (const file of [
  'blocks/paragraph/src/utils/merge-with-prev.ts',
  'blocks/paragraph/src/utils/forward-delete.ts',
  'blocks/list/src/utils/forward-delete.ts',
  'blocks/callout/src/commands/callout-to-paragraph.ts',
  'inlines/preset/src/command/delete-text.ts',
  'shared/src/commands/model-crud/replace-selected-text-with-blocks.ts',
]) {
  seams['../../blocksuite/affine/' + file] = ['deleteJoinedBlock'];
}
seams['../../blocksuite/framework/std/src/inline/range/range-binding.ts'] = [
  'deleteJoinedBlock',
  'externalEdit',
];
// Every command that inserts a block in place of a blank line.
for (const file of [
  'blocks/attachment/src/configs/slash-menu.ts',
  'blocks/bookmark/src/configs/slash-menu.ts',
  'blocks/data-view/src/configs/slash-menu.ts',
  'blocks/database/src/commands.ts',
  'blocks/embed/src/embed-figma-block/configs/slash-menu.ts',
  'blocks/embed/src/embed-github-block/configs/slash-menu.ts',
  'blocks/embed/src/embed-iframe-block/commands/insert-empty-embed-iframe.ts',
  'blocks/embed/src/embed-loom-block/configs/slash-menu.ts',
  'blocks/embed/src/embed-youtube-block/configs/slash-menu.ts',
  'blocks/image/src/commands/insert-images.ts',
  'blocks/latex/src/commands.ts',
  'blocks/surface-ref/src/commands.ts',
  'blocks/table/src/commands.ts',
  'widgets/keyboard-toolbar/src/config.ts',
]) {
  seams['../../blocksuite/affine/' + file] = ['deleteBlankLine'];
}
seams['core/src/blocksuite/utils/update-block.ts'] = [
  'deleteReplacedBlocks',
  'keepHiddenBlocks',
];
seams['core/src/blocksuite/ai/utils/editor-actions.ts'] = [
  'deleteForReplacement',
];
// Columns and views of plugins in databases.
Object.assign(seams, {
  '../../blocksuite/affine/blocks/database/src/data-source.ts': [
    'extensionProperties',
    'extensionViews',
    'storedType',
  ],
  '../../blocksuite/affine/data-view/src/widget-presets/tools/tools-view.ts': [
    'table',
  ],
  // Without it, a write in an effect replaces every cell of a database.
  '../../blocksuite/framework/store/src/model/block/sync-controller.ts': [
    '_synced',
  ],
});
// Files and workspace data of plugins outlive the plugins themselves.
for (const [file, name] of [
  ['core/src/modules/blob-management/entity/unused-blobs.ts', 'pluginBlobKeys'],
  [
    '../../blocksuite/affine/widgets/linked-doc/src/transformers/zip.ts',
    'archiveData',
  ],
  ['core/src/components/hooks/affine/use-export-page.ts', 'askWorkspaceData'],
  ['core/src/desktop/dialogs/import/index.tsx', 'askWorkspaceData'],
]) {
  seams[file] = [...(seams[file] ?? []), name];
}
// Every "Duplicate" action that does not go through a snapshot.
for (const file of [
  'blocks/attachment/src/configs/toolbar.ts',
  'blocks/bookmark/src/configs/toolbar.ts',
  'blocks/code/src/code-toolbar/utils.ts',
  'blocks/embed/src/configs/toolbar.ts',
  'blocks/embed/src/embed-html-block/configs/toolbar.ts',
  'blocks/embed/src/embed-iframe-block/configs/toolbar.ts',
  'blocks/embed-doc/src/embed-linked-doc-block/configs/toolbar.ts',
  'blocks/embed-doc/src/embed-synced-doc-block/configs/toolbar.ts',
  'blocks/image/src/utils.ts',
  'widgets/slash-menu/src/config.ts',
]) {
  const path = '../../blocksuite/affine/' + file;
  seams[path] = [...(seams[path] ?? []), 'addBlockCopy'];
}
for (const app of ['web', 'android', 'ios', 'mobile', 'electron-renderer']) {
  const dir = `apps/${app}/src/${app === 'electron-renderer' ? 'app/' : ''}`;
  seams[dir + 'index.tsx'] = ['bootPluginHost'];
  seams[dir + 'app.tsx'] = ['PluginStartup'];
  // Where the client has registered all of its services.
  const graph =
    dir + (app === 'electron-renderer' ? 'effects/index.ts' : 'app.tsx');
  seams[graph] = [...(seams[graph] ?? []), 'configurePluginHostModule'];
}
test("every client that has the app's services applies plugins to them", async () => {
  const apps = new URL('../../apps/', import.meta.url);
  const clients = [];
  for (const app of await readdir(apps)) {
    const src = new URL(`${app}/src/`, apps);
    for (const file of await readdir(src, { recursive: true }).catch(
      () => []
    )) {
      if (
        /\.tsx?$/.test(file) &&
        (await readFile(new URL(file, src), 'utf8')).includes(
          'configureCommonModules(framework)'
        )
      ) {
        clients.push(`${app}/${file}`);
      }
    }
  }
  assert.deepEqual(clients.sort(), [
    'android/app.tsx',
    'electron-renderer/app/effects/modules.ts',
    'ios/app.tsx',
    'mobile/app.tsx',
    'web/app.tsx',
  ]);
});
for (const app of ['android', 'ios']) {
  seams[`apps/${app}/src/app.tsx`].push('receivePluginCallback');
}
for (const [file, symbols] of Object.entries(seams)) {
  test(file, async () => {
    const text = await readFile(
      new URL('../../' + file, import.meta.url),
      'utf8'
    );
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    assert.deepEqual(ast.parseDiagnostics, [], file);
    const missing = new Set(symbols);
    function walk(node) {
      if (ts.isImportDeclaration(node)) {
        return;
      }
      if (ts.isIdentifier(node) && missing.has(node.text)) {
        const parent = node.parent;
        if (
          [
            'configurePluginHostModule',
            'createPluginIndex',
            'usePluginWorkspace',
            'pluginPreload',
            'useEditorRevision',
            'pluginSchemas',
            'usePluginSettingsTabs',
            'bootPluginHost',
          ].includes(node.text)
        ) {
          if (ts.isCallExpression(parent) && parent.expression === node) {
            missing.delete(node.text);
          }
          return;
        }
        // Every build needs this one, to keep plugin data with its block.
        if (node.text === 'PluginViewBridge') {
          if (
            ts.isArrayLiteralExpression(parent) &&
            ts.isNewExpression(parent.parent)
          ) {
            missing.delete(node.text);
          }
          return;
        }
        if (node.text === 'PluginStoreBridge') {
          if (
            ts.isArrayLiteralExpression(parent) &&
            ts.isConditionalExpression(parent.parent) &&
            parent.parent.whenTrue === parent &&
            ts.isSpreadElement(parent.parent.parent.parent) &&
            ts.findAncestor(parent, ts.isNewExpression)
          ) {
            missing.delete(node.text);
          }
          return;
        }
        if (
          [
            'PluginSettings',
            'PluginDocument',
            'PluginStartup',
            'MobilePluginSheet',
            'PluginSlot',
          ].includes(node.text)
        ) {
          if (
            ts.isJsxSelfClosingElement(parent) ||
            ts.isJsxOpeningElement(parent)
          ) {
            missing.delete(node.text);
          }
          return;
        }
      }
      if (
        ts.isIdentifier(node) ||
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node)
      ) {
        missing.delete(node.text);
      }
      ts.forEachChild(node, walk);
    }
    walk(ast);
    assert.deepEqual([...missing], [], file);
    if (symbols.includes('commandInvoked')) {
      assert.match(
        text,
        /commandInvoked\.next\(options\.id\);\s*return options\.run\(\)/
      );
    }
    if (symbols.includes('snapshots')) {
      assert.equal(
        text.match(/\.\.\.transferHooks\.snapshots\b/g)?.length,
        /commit-service|clipboard\/utils|clone-utils|drag-event/.test(file)
          ? 1
          : 2,
        file
      );
    }
    if (symbols.includes('configurePluginHostModule')) {
      // A service that the client adds later would collide with a plugin's and
      // stop the app. The provider collects event handlers when it is created.
      const [before, after, ...more] = text.split(
        /configurePluginHostModule\(framework\);\s*(?:\/\/.*\s*)?const frameworkProvider = framework\.provider\(\);/
      );
      assert(after, 'Apply plugins directly before the provider is created');
      assert.deepEqual(more, []);
      assert.doesNotMatch(before, /frameworkProvider\.get\(/);
      assert.doesNotMatch(after, /\(framework\)|\bframework\s*\.\s*\w+\(/);
    }
    if (symbols.includes('registerPluginProtocol')) {
      assert.match(
        text,
        /\.then\(BUILD_CONFIG\.enablePlugins \? registerPluginProtocol : undefined\)/
      );
    }
    if (symbols.includes('PluginStartup')) {
      assert.match(
        text,
        /<FrameworkRoot\b[^>]*>[\s\S]*<PluginStartup\s*\/>[\s\S]*<\/FrameworkRoot>/
      );
    }
    if (symbols.includes('bootPluginHost')) {
      assert.doesNotMatch(text, /from ['"]\.\/app['"]/);
      assert.match(
        text,
        /await bootPluginHost\([^)]+\);[\s\S]*await import\((?:\/\* webpackMode: "eager" \*\/ )?['"]\.\/app['"]\)/
      );
    }
  });
}

test('the theme variables of plugins follow variables that AFFiNE still has', async () => {
  const theme = await loadModule('../src/theme.ts');
  const { controlStyle } = await loadModule('../src/control-style.ts');
  const css = await readFile(
    new URL(
      '../../../../node_modules/@toeverything/theme/dist/style.css',
      import.meta.url
    ),
    'utf8'
  );
  const blocks = selector =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, name]) => name.trim() === selector)
      .map(([, , body]) => body)
      .join(';');
  const [root, light, dark] = [
    ':root',
    '[data-theme=light]',
    '[data-theme=dark]',
  ].map(blocks);
  const sources = new Set(
    [...controlStyle.matchAll(/var\((--affine-(?!ext-)[\w-]+)/g)].map(
      ([, name]) => name
    )
  );
  for (const [token, [source]] of Object.entries(theme.themeTokens)) {
    assert(theme.themeStyle.includes(`${token}:`), token);
    if (source) sources.add(source);
  }
  assert(sources.size > 8, 'The style sheets were not read');
  for (const source of sources) {
    // A colour has to change with the theme.
    const scopes = source.startsWith('--affine-v2-') ? [light, dark] : [root];
    for (const scope of scopes) {
      assert(scope.includes(`${source}:`), `AFFiNE no longer has ${source}`);
    }
  }
});

test('the desktop app keeps the compiled code of its scripts between starts', async () => {
  // Without it each start compiles all of the app again, for half a second.
  const main = await readFile(
    new URL('../../apps/electron/src/main/index.ts', import.meta.url),
    'utf8'
  );
  assert.match(
    main,
    /scheme: 'assets',\s*privileges: \{[^}]*standard: true,[^}]*codeCache: true,/
  );
});
