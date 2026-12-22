import { transferHooks } from '@blocksuite/affine/store';
import { type Framework, useFramework } from '@toeverything/infra';
import { useEffect, useRef, useSyncExternalStore } from 'react';

import pkg from '../../core/package.json';
import type * as Registry from '../../core/src/commands/registry';
import type { Workspace as AffineWorkspace } from '../../core/src/modules/workspace';
import { setPluginAIHost } from './ai-bridge';
import { prepareAIEdit } from './ai-edits';
import { lazyAI } from './ai-lazy';
import { presentAIReview } from './ai-review';
import { archiveNotice } from './archive-notice';
import { claimDesktop } from './desktop-bridge';
import { EditorBridge } from './editor';
import { Glyph } from './glyph';
import { Host } from './host';
import type { Platform } from './manifest';
import { markerStyle } from './marker-style';
import { type Options } from './plugin';
import { listen } from './search';
import { removeBlockData, snapshotMiddleware } from './snapshot';
import {
  accountStorage,
  currentAccount,
  discoverSources,
  isSafeMode,
  setSourceEnabled,
} from './startup';
import type { Workspace } from './workspace';

export let host: Host | undefined;
export let editor: EditorBridge | undefined;

// Keep application service lookups at the edge of the host. WorkspaceBinding
// also accepts lightweight workspace adapters without a framework scope.
function affineWorkspace(workspace: Workspace) {
  return workspace as unknown as AffineWorkspace;
}

const snapshot = snapshotMiddleware();
let services: ReturnType<typeof useFramework> | undefined;
let rootServices: ReturnType<typeof useFramework> | undefined;
const empty = () => () => {};

// Android registers its chunked saver when ./app loads, after host boot.
// The WebView silently ignores anchor downloads, including blob URLs.
async function saveOnAndroid(blob: Blob, name: string, signal: AbortSignal) {
  const { getNativeFileSaver } =
    await import('@blocksuite/affine/shared/utils');
  signal.throwIfAborted();
  const save = getNativeFileSaver();
  if (!save) {
    throw new Error('Android file saver unavailable');
  }
  await save(blob, name);
}

const revision = () => host?.revision ?? 0;
const editorRevision = () => host?.editorRevision ?? 0;
export const usePluginRevision = () =>
  useSyncExternalStore(host?.updates.subscribe ?? empty, revision, revision);
export const useEditorRevision = () =>
  useSyncExternalStore(
    host?.editorUpdates.subscribe ?? empty,
    editorRevision,
    editorRevision
  );

export async function bootPluginHost(platform: Platform) {
  // Preserve block metadata during imports and duplication even in default
  // builds and safe mode. The middleware only copies data.
  transferHooks.snapshots.add(snapshot);
  transferHooks.archiveNotices.set('plugins', archiveNotice);
  if (!BUILD_CONFIG.enablePlugins) {
    return;
  }
  try {
    const api = platform === 'desktop' ? claimDesktop() : undefined;
    if (await isSafeMode(api)) {
      return;
    }

    const storage = accountStorage();
    const modules: Record<string, unknown> = {};
    let registry: typeof Registry | undefined;
    const runtime = new Host({
      platform,
      version: pkg.version,
      modules,
      storage,
      ai: lazyAI(() => affineWorkspace(runtime.binding.require())),
      aiEdits: (...args) =>
        prepareAIEdit(runtime.binding, 'affine-ext:ai')(...args),
      aiReview: presentAIReview,
      nativeSave: platform === 'android' ? saveOnAndroid : undefined,
      setEnabled: async (id, value, source) =>
        setSourceEnabled(storage, id, value, source),
      service: identifier => (services ?? rootServices)?.get(identifier),
      palette: (command, run) => {
        if (
          registry?.AffineCommandRegistry.getAll().some(
            existing => existing.id === command.id
          )
        ) {
          throw new Error(`Command collision: ${command.id}`);
        }
        return (
          registry?.registerAffineCommand({
            id: command.id,
            label: command.title,
            icon: command.icon ? <Glyph path={command.icon} /> : null,
            keyBinding:
              command.keybinding && command.editor
                ? { binding: command.keybinding, capture: true }
                : command.keybinding,
            run: () => {
              if (command.editor && command.keybinding) {
                editor?.syncShortcutSelection();
              }
              return run();
            },
          }) ?? (() => {})
        );
      },
      execute: id => {
        const command = registry?.AffineCommandRegistry.get(id);
        if (!command) {
          throw new Error(`Unknown command: ${id}`);
        }
        return command.run();
      },
      search: async (ws, text, options) => {
        const [{ DocsSearchService }, { firstValueFrom }] = await Promise.all([
          import('../../core/src/modules/docs-search'),
          import('rxjs'),
        ]);
        const workspace = affineWorkspace(runtime.binding.require(ws));
        const prefer =
          (options as { prefer?: string } | undefined)?.prefer === 'remote'
            ? 'remote'
            : 'local';
        const results = await firstValueFrom(
          workspace.scope.get(DocsSearchService).search$(text, prefer)
        );
        return JSON.parse(JSON.stringify(results));
      },
    } satisfies Options);
    host = runtime;
    setPluginAIHost(runtime);
    editor = new EditorBridge(runtime);

    bindPermissions(runtime);
    transferHooks.beforeDelete.add(removeBlockData);

    const { sources, account, server } = await discoverSources(
      platform,
      storage,
      runtime.errors
    );
    runtime.account = account;
    runtime.server = server;
    if (sources.length) {
      const [shared, commands] = await Promise.all([
        import('./shared'),
        import('../../core/src/commands/registry'),
      ]);
      registry = commands;
      // Built-in keyboard shortcuts and palette entries call .run() directly.
      commands.commandInvoked$.subscribe(id => {
        void runtime.fire('onCommand:' + id).catch(console.error);
      });
      Object.assign(modules, shared.modules);
      Object.assign(globalThis, {
        __AFFINE_EXT__: { modules: Object.freeze(modules) },
      });
      await runtime.load(sources);

      if (runtime.entries.size) {
        await bindNavigation(runtime);
      }
    }
  } catch (error) {
    host?.errors.push(String(error));
    console.warn('Plugin startup:', error);
  }
}

function bindPermissions(runtime: Host) {
  runtime.binding.docReadPermission = async (workspace, id) => {
    const ws = affineWorkspace(workspace);
    if (ws.openOptions.isSharedMode) {
      return false;
    }
    if (ws.flavour === 'local') {
      return true;
    }
    const { GuardService } = await import('../../core/src/modules/permissions');
    return ws.scope.get(GuardService).can('Doc_Read', id);
  };
  runtime.binding.docPermission = async (workspace, id) => {
    const ws = affineWorkspace(workspace);
    if (ws.openOptions.isSharedMode) {
      return () => false;
    }
    if (ws.flavour === 'local') {
      return () => true;
    }
    const { GuardService } = await import('../../core/src/modules/permissions');
    const guard = ws.scope.get(GuardService);
    const permission = guard.can$('Doc_Update', id);
    if (permission.value === undefined) {
      await guard.can('Doc_Update', id).catch(() => false);
    }
    return () => permission.value === true;
  };
  runtime.binding.opened.subscribe(() => {
    const ws = affineWorkspace(runtime.binding.require());
    if (ws.flavour === 'local' || ws.openOptions.isSharedMode) {
      return;
    }
    runtime.binding.canWriteWorkspace = false;
    import('../../core/src/modules/permissions')
      .then(async ({ GuardService }) => {
        const guard = ws.scope.get(GuardService);
        if (!Object.is(ws, runtime.binding.workspace)) {
          return;
        }
        const permission = guard.can$('Workspace_Properties_Update');
        const sub = permission.subscribe(value => {
          if (Object.is(ws, runtime.binding.workspace)) {
            runtime.binding.canWriteWorkspace = value === true;
          }
        });
        const off = runtime.binding.closed.subscribe(() => {
          sub.unsubscribe();
          off();
        });
        if (permission.value === undefined) {
          await guard.can('Workspace_Properties_Update');
        }
      })
      .catch(console.warn);
  });
}

async function bindNavigation(runtime: Host) {
  const [{ WorkbenchService }, { EditorService }] = await Promise.all([
    import('../../core/src/modules/workbench'),
    import('../../core/src/modules/editor'),
  ]);
  runtime.binding.view = () => {
    const editor = services?.get(EditorService).editor;
    if (!editor || editor.doc.id !== runtime.binding.activeDocId) {
      return;
    }
    return {
      mode: editor.mode$.value,
      host: editor.editorContainer$.value?.host,
      watchHost: refresh => editor.editorContainer$.subscribe(refresh),
      switchMode() {
        if (editor.doc.trash$.value || editor.isSharedMode) {
          throw new Error('Mode switching unavailable');
        }
        editor.setMode('edgeless');
        editor.setSelector(undefined);
      },
    };
  };
  runtime.binding.openDoc = (docId, blockId) => {
    if (
      docId === runtime.binding.activeDocId &&
      blockId &&
      editor?.reveal(blockId)
    ) {
      return;
    }
    const ws = affineWorkspace(runtime.binding.require());
    ws.scope.get(WorkbenchService).workbench.openDoc({
      docId,
      blockIds: blockId ? [blockId] : undefined,
    });
  };
}

export function configurePluginHostModule(framework: Framework) {
  host?.extensions.applyFramework(framework);
}

export function PluginStartup() {
  const provider = useFramework();
  useEffect(() => {
    const runtime = host;
    if (!runtime || (!runtime.entries.size && runtime.account === undefined)) {
      return;
    }
    rootServices = provider;
    let active = true;
    let unsubscribeAccount: (() => void) | undefined;
    import('../../core/src/modules/workspace')
      .then(({ WorkspacesService }) => {
        if (!active) {
          return;
        }
        const list = provider.get(WorkspacesService).list;
        runtime.binding.listWorkspaces = () =>
          list.workspaces$.value.map(({ id }) => ({
            id,
            activeDocId:
              id === runtime.binding.current?.id
                ? runtime.binding.activeDocId
                : undefined,
          }));
      })
      .catch(console.warn);
    const stop = listen(
      () => runtime.binding.current?.id,
      () => [...runtime.providers]
    );
    const announce = () => {
      if ('announce' in stop && typeof stop.announce === 'function') {
        stop.announce();
      }
    };
    const offProviders = runtime.providerUpdates.subscribe(announce);
    const offWorkspace = runtime.binding.opened.subscribe(announce);
    const offClose = runtime.binding.closed.subscribe(announce);
    const start = async () => {
      if (runtime.account !== undefined) {
        const { DefaultServerService, AccountChanged, AuthService } =
          await import('../../core/src/modules/cloud');
        if (!active) {
          return;
        }
        const { scope } = provider.get(DefaultServerService).server;
        unsubscribeAccount = scope.eventBus.on(AccountChanged, account => {
          if ((account?.id ?? 'local') !== runtime.account) {
            active = false;
            runtime.account = account?.id ?? 'local';
            runtime.update();
            location.reload();
          }
        });
        // A revalidation may already have fired. Confirm a mismatch with the
        // server because the profile cache can still be empty on first login.
        const account = scope.get(AuthService).session.account$.value;
        if ((account?.id ?? 'local') !== runtime.account) {
          const current = await currentAccount();
          if (!active) {
            return;
          }
          if (current === undefined) {
            runtime.errors.push(
              'Plugin activation deferred: session unavailable. Reload to retry.'
            );
            runtime.update();
            return;
          }
          if (current !== runtime.account) {
            runtime.account = current;
            runtime.update();
            location.reload();
            return;
          }
        }
      }
      await runtime.start();
    };
    start().catch(console.error);
    return () => {
      active = false;
      unsubscribeAccount?.();
      rootServices = undefined;
      runtime.binding.listWorkspaces = undefined;
      offProviders();
      offWorkspace();
      offClose();
      stop();
    };
  }, [provider]);
  return host?.entries.size ? <style>{markerStyle}</style> : null;
}

export function usePluginWorkspace(workspace: unknown) {
  useEffect(() => {
    if (!workspace || !host?.entries.size) {
      return;
    }
    const { binding } = host;
    // A child document can mount first. Keep its selection and permissions.
    if (binding.workspace !== workspace) {
      binding.set(workspace as Workspace);
    }
    return () => {
      if (binding.workspace === workspace) {
        binding.set();
      }
    };
  }, [workspace]);
}

export function PluginDocument({
  workspace,
  id,
  readonly,
}: {
  workspace: unknown;
  id: string;
  readonly: boolean;
}) {
  const provider = useFramework();
  const readOnlyRef = useRef(readonly);
  readOnlyRef.current = readonly;
  useEffect(() => {
    if (!host?.entries.size) {
      return;
    }
    services = provider;
    host.binding.set(workspace as Workspace, id, readOnlyRef.current);
    // On mobile, AFFiNE can bind the container after the last BlockSuite
    // mount and layout event. Recheck the active view at that boundary too.
    const container =
      editor && host.binding.view?.()?.watchHost(editor.refresh);
    return () => {
      container?.unsubscribe();
      if (services === provider) {
        services = undefined;
        if (host?.binding.activeDocId === id) {
          host.binding.readOnly = false;
          host.binding.set(host.binding.workspace);
        }
      }
    };
  }, [provider, workspace, id]);
  useEffect(() => {
    if (host && services === provider) {
      host.binding.readOnly = readonly;
      editor?.refresh();
    }
  }, [provider, workspace, id, readonly]);
  return null;
}
