import type { NativeFileSaver } from '@blocksuite/affine/shared/utils';
import { transferHooks } from '@blocksuite/affine/store';
import { type Framework, useFramework } from '@toeverything/infra';
import { useEffect, useRef, useSyncExternalStore } from 'react';

import pkg from '../../core/package.json';
import type * as Registry from '../../core/src/commands/registry';
import type { WorkspacesService } from '../../core/src/modules/workspace';
import type {
  NativeActionIPC,
  RecordPushIPC,
  RecordSessionIPC,
  SecretRequest,
  SecretResponse,
} from '../types/preload';
import { bindPermissions } from './access';
import { connectAccounts } from './accounts';
import { ActiveViews } from './active-views';
import { affineWorkspace } from './affine-workspace';
import { setPluginAIHost } from './ai-bridge';
import { prepareAIEdit } from './ai-edits';
import { lazyAI } from './ai-lazy';
import { presentAIReview } from './ai-review';
import { captureAnchorSplit } from './anchors-split';
import { archiveNotice } from './archive-notice';
import { connectWindows } from './cross-window';
import { reviewedOrigin } from './data';
import { DeploymentAccess } from './deployment-access';
import { isDeployment } from './deployment-mode';
import { claimDesktop, reportPageWork } from './desktop-bridge';
import { watchDeveloper, withDeveloper } from './dev-mode';
import { markdownViews } from './doc-convert';
import { EditorBridge } from './editor';
import { errorText, PluginError } from './errors';
import { Host } from './host';
import { connectWorkspaces } from './known-workspaces';
import { Lifetime } from './lifetime';
import { flushWriters } from './local-writer';
import type { Platform } from './manifest';
import { markerStyle } from './marker-style';
import { bindNavigation } from './navigation';
import type { SendRequest } from './net';
import { authPlatform, openExternal as openWebPage } from './oauth';
import { commandPalette } from './palette';
import { askPermission } from './permission-question';
import { type Options } from './plugin';
import { forgetRecordPages } from './record-offline-storage';
import { listen } from './search';
import {
  documentReferences,
  documentSearch,
  indexProgress,
} from './search-adapter';
import { connectIndex } from './search-api';
import { nativeSecrets } from './secrets';
import { comesFromSettings } from './settings-return';
import { rememberSharedDevice } from './shared-data';
import { offerSharedData } from './shared-data-review';
import {
  convertBlockData,
  duplicateBlockData,
  pasteBlockData,
  removeBlockData,
  restoreWorkspaceData,
  saveWorkspaceData,
  snapshotMiddleware,
} from './snapshot';
import {
  accountStorage,
  discoverSources,
  isSafeMode,
  setSourceEnabled,
} from './startup';
import { connectUpdates } from './update-notices';
import type { ReadonlyReason, Workspace } from './workspace';
import type { WorkspaceJump } from './workspace-lifecycle-adapter';

export let host: Host | undefined;
/**
 * Lists the plugins while they are off. Only the settings may use it: for the
 * rest of the app, safe mode is a start without a plugin host.
 */
export let safeModeHost: Host | undefined;
export let editor: EditorBridge | undefined;

const snapshot = snapshotMiddleware();
let views: ActiveViews<ReturnType<typeof useFramework>> | undefined;
let container: { unsubscribe(): void } | undefined;
let rootServices: ReturnType<typeof useFramework> | undefined;
let accessCommands: typeof Registry | undefined;
const empty = () => () => {};

// The mobile apps register their chunked saver when ./app loads, after host
// boot. Their web views silently ignore anchor downloads, including blob URLs.
const saveInApp: NativeFileSaver = async (blob, name, options) => {
  const { getNativeFileSaver } =
    await import('@blocksuite/affine/shared/utils');
  options?.signal?.throwIfAborted();
  const save = getNativeFileSaver();
  if (!save) {
    throw new PluginError('unavailable', 'File saver unavailable');
  }
  return save(blob, name, options);
};

// Manifests are checked only when the host loads them.
const usesInternals = (manifest: unknown) =>
  (manifest as { tier?: unknown } | null)?.tier === 'internals';

const listed = () => host ?? safeModeHost;
const revision = () => listed()?.revision ?? 0;
const editorRevision = () => host?.editorRevision ?? 0;
export const usePluginRevision = () =>
  useSyncExternalStore(
    listed()?.updates.subscribe ?? empty,
    revision,
    revision
  );
export const useEditorRevision = () =>
  useSyncExternalStore(
    host?.editorUpdates.subscribe ?? empty,
    editorRevision,
    editorRevision
  );

type SendSecret = (request: SecretRequest) => Promise<SecretResponse>;

/** What the Android and iOS apps lend to plugins. */
export type NativeClient = {
  nativeActions?: NativeActionIPC;
  recordPush?: RecordPushIPC;
  recordSession?: RecordSessionIPC;
  secrets?: SendSecret;
  net?: SendRequest;
  openExternal?: (url: string) => void;
};

// Only with plugins, because Linux can ask for the keyring's password here.
// Before they start, because `ctx.secrets.protection` is synchronous.
async function connectSecrets(runtime: Host, send?: SendSecret) {
  if (!send) {
    return;
  }
  const response = await send({ type: 'encrypted' }).catch(() => undefined);
  runtime.secrets.connect(
    nativeSecrets(send),
    !!response?.ok && !!response.encrypted
  );
}

// Nothing here may delay or break the start that is meant to repair the app.
async function manageInSafeMode(
  platform: Platform,
  storage: ReturnType<typeof accountStorage>,
  dataStorage: ReturnType<typeof accountStorage> | undefined,
  secrets?: SendSecret
) {
  const runtime = new Host({
    managementOnly: true,
    platform,
    version: pkg.version,
    modules: {},
    storage,
    dataStorage,
    setEnabled: async (id, value, source) =>
      setSourceEnabled(storage, id, value, source),
  });
  safeModeHost = runtime;
  setPluginAIHost(runtime, { isSafeMode: true });
  try {
    const { sources, account, server } = await discoverSources(
      platform,
      storage,
      runtime.errors,
      { saved: true, version: pkg.version }
    );
    runtime.account = account;
    runtime.server = server;
    if (sources.length) {
      // Removing a plugin also deletes its secrets.
      await connectSecrets(runtime, secrets);
    }
    connectWindows(runtime);
    await runtime.load(sources);
  } finally {
    runtime.update();
  }
}

export async function bootPluginHost(
  platform: Platform,
  native: NativeClient = {}
) {
  // Preserve block metadata during imports, copies and type changes, even in
  // default builds and safe mode. These hooks only copy data.
  transferHooks.snapshots.add(snapshot);
  transferHooks.beforeReplace.add(convertBlockData);
  transferHooks.afterCopy.add(duplicateBlockData);
  transferHooks.afterRebuild.add(pasteBlockData);
  transferHooks.beforeTextSplit.add(captureAnchorSplit);
  transferHooks.archiveNotices.set('plugins', archiveNotice);
  transferHooks.archiveData.set('plugins', {
    save: saveWorkspaceData,
    restore: restoreWorkspaceData,
  });
  if (!BUILD_CONFIG.enablePlugins) {
    if (platform === 'android' || platform === 'desktop')
      forgetRecordPages(accountStorage());
    return;
  }
  // The budget of this start covers the catalog and the plugin files.
  const started = performance.now();
  try {
    const api = platform === 'desktop' ? claimDesktop() : undefined;
    const safe = await isSafeMode(api);
    const storage = accountStorage();
    const nativeData = platform !== 'web' && platform !== 'mobile';
    const dataStorage = nativeData ? accountStorage() : undefined;
    if (safe) {
      if (isDeployment()) return;
      manageInSafeMode(
        platform,
        storage,
        dataStorage,
        api?.secrets ?? native.secrets
      ).catch(error => {
        safeModeHost?.errors.push(errorText(error));
        console.warn('Plugin list:', error);
      });
      return;
    }
    if (nativeData) {
      rememberSharedDevice();
    }
    const { openExternal } = native;
    const modules: Record<string, unknown> = {};
    const coreServices: Record<string, unknown> = {};
    const coreScopes: Record<string, unknown> = {};
    let registry: typeof Registry | undefined;
    const runtime = new Host({
      platform,
      version: pkg.version,
      modules,
      services: coreServices,
      scopes: coreScopes,
      databases: async () =>
        (await import('./database-views')).databaseExtensions,
      storage,
      dataStorage,
      auth: authPlatform(platform, {
        scheme: api?.scheme,
        callbacks: api && {
          wait: (plugin, state) => api.waitForCallback({ plugin, state }),
          drop(plugin, state) {
            api.dropCallback({ plugin, state }).catch(console.warn);
          },
        },
        openExternal,
      }),
      openExternal,
      net: api?.net ?? native.net,
      watchPage: api?.watchPage,
      systemShortcut: api?.systemShortcut,
      recordPush: api?.recordPush ?? native.recordPush,
      recordSession: api?.recordSession ?? native.recordSession,
      nativeActions: api?.nativeAction
        ? { send: api.nativeAction, scheme: api.scheme }
        : platform === 'android' && native.nativeActions
          ? { send: native.nativeActions, scheme: 'affine' }
          : undefined,
      askPermission,
      ai: lazyAI(() => affineWorkspace(runtime.binding.require())),
      aiConversations: async account =>
        (await import('./ai-conversation-adapter')).conversationAdapter(
          runtime,
          account
        ),
      aiEdits: (...args) =>
        prepareAIEdit(runtime.binding, reviewedOrigin)(...args),
      aiReview: presentAIReview,
      nativeSave:
        platform === 'android' || platform === 'ios' ? saveInApp : undefined,
      setEnabled: async (id, value, source) =>
        setSourceEnabled(storage, id, value, source),
      service: identifier => {
        const { workspace } = runtime.binding;
        const scope =
          views?.current?.provider ??
          (workspace ? affineWorkspace(workspace).scope : rootServices);
        return scope?.getOptional(identifier);
      },
      ...commandPalette(
        () => registry,
        () => editor
      ),
      search: (...args) => documentSearch(runtime.binding)(...args),
      references: (...args) => documentReferences(runtime.binding)(...args),
      watchIndex: (...args) => indexProgress(runtime.binding)(...args),
    } satisfies Options);
    if (!nativeData) {
      runtime.grants.appOrigins = () => [location.origin];
    }
    // Loading a plugin that is on starts this.
    runtime.binding.setObserving(false);
    if (platform === 'desktop') {
      runtime.binding.nativeFind = async () => {
        const { FindInPageService } =
          await import('../../core/src/modules/find-in-page');
        const find = affineWorkspace(
          runtime.binding.require()
        ).scope.getOptional(FindInPageService)?.findInPage;
        if (!find)
          throw new PluginError('unavailable', 'Desktop search unavailable');
        return query => find.findInPage(query);
      };
    }
    runtime.binding.backlinkViewer = async () =>
      (await import('./core-backlinks')).backlinkViewer;
    if (api) {
      // Before any plugin loads, because the user can close the app meanwhile.
      runtime.unsavedWork.connectDesktop(reportPageWork);
    }
    host = runtime;
    setPluginAIHost(runtime, {
      renderMarkdown(element, markdown) {
        const lifetime = new Lifetime();
        const { binding } = runtime;
        markdownViews({ binding, lifetime, check() {} }, url =>
          openWebPage(url, platform, openExternal)
        )(element, markdown);
        return { dispose: () => lifetime.dispose() };
      },
    });
    const bridge = new EditorBridge(runtime);
    editor = bridge;
    views = new ActiveViews(runtime.binding, () => {
      container?.unsubscribe();
      bridge.switched();
      // On mobile, AFFiNE can bind the container after the last BlockSuite
      // mount and layout event. Recheck the active view at that boundary too.
      container = runtime.binding.view?.()?.watchHost(bridge.refresh);
    });

    bindPermissions(runtime);
    runtime.useWorkspacePolicy(async workspace =>
      (await import('./workspace-extension-adapter')).workspacePolicyAdapter(
        workspace
      )
    );
    transferHooks.beforeDelete.add(removeBlockData);

    const found = await discoverSources(platform, storage, runtime.errors, {
      deployment: isDeployment()
        ? async () => (await import('./deployment-pack')).deploymentPack()
        : undefined,
      featureOverrides: runtime.featureOverrides,
      version: pkg.version,
    });
    const { sources, withdrawn, account, server, developer } = isDeployment()
      ? { ...found, developer: undefined }
      : await withDeveloper(found, storage, runtime.errors);
    runtime.account = account;
    runtime.server = server;
    // Removing the final package also removes the post-render account
    // listener. Retire its authorizations here while storage is available.
    if (nativeData && isDeployment() && !sources.length)
      forgetRecordPages(storage);
    if (sources.length) {
      const [, shared, commands] = await Promise.all([
        connectSecrets(runtime, api?.secrets ?? native.secrets),
        import('./shared'),
        import('../../core/src/commands/registry'),
      ]);
      registry = commands;
      if (isDeployment()) accessCommands = registry;
      // Built-in keyboard shortcuts and palette entries call .run() directly.
      commands.commandInvoked$.subscribe(id => {
        void runtime.fire('onCommand:' + id).catch(console.error);
      });
      Object.assign(modules, shared.modules);
      // A plugin can also be added or enabled later in this session.
      if (sources.some(({ manifest }) => usesInternals(manifest))) {
        const core = await import('./core-services');
        Object.assign(coreServices, core.coreServices);
        Object.assign(coreScopes, core.coreScopes);
      }
      Object.assign(globalThis, {
        __AFFINE_EXT__: { modules: Object.freeze(modules) },
      });
      // Loading can take a while. Do not miss what the user decides meanwhile.
      if (!isDeployment()) connectWindows(runtime);
      await runtime.load(sources, withdrawn, started);

      if (runtime.entries.size) {
        const [
          { documentServices },
          { organisationServices },
          { userDataServices },
        ] = await Promise.all([
          import('./core-documents'),
          import('./core-organisation'),
          import('./core-user-data'),
          bindNavigation(
            runtime,
            () => views?.current?.provider,
            () => editor
          ),
        ]);
        runtime.binding.documents = documentServices();
        runtime.binding.organisation = organisationServices();
        runtime.binding.userData = userDataServices();
      }
    } else if (withdrawn?.length) {
      // Nothing can run, but Settings can remove them with their data.
      await connectSecrets(runtime, api?.secrets ?? native.secrets);
      if (!isDeployment()) connectWindows(runtime);
      await runtime.load([], withdrawn);
    }
    if (developer) {
      watchDeveloper(runtime, storage, developer);
    }
  } catch (error) {
    host?.errors.push(errorText(error));
    console.warn('Plugin startup:', error);
  }
}

export function configurePluginHostModule(framework: Framework) {
  host?.extensions.applyFramework(framework);
}

async function openPluginSettings(workspace = host?.binding.require()) {
  if (isDeployment()) return;
  const { WorkspaceDialogService } =
    await import('../../core/src/modules/dialogs');
  affineWorkspace(workspace as Workspace)
    .scope.get(WorkspaceDialogService)
    .open('setting', { activeTab: 'plugin:manage' });
}

export function PluginStartup() {
  const provider = useFramework();
  useEffect(() => {
    const runtime = host;
    if (
      !runtime ||
      (!runtime.entries.size &&
        !runtime.withdrawn.size &&
        runtime.account === undefined)
    ) {
      return;
    }
    rootServices = provider;
    let active = true;
    let accounts: ReturnType<typeof connectAccounts> | undefined;
    let updates: ReturnType<typeof connectUpdates> | undefined;
    let list: WorkspacesService['list'] | undefined;
    let disconnectWorkspaces: (() => void) | undefined;
    import('../../core/src/modules/workspace')
      .then(({ WorkspacesService }) => {
        if (!active) {
          return;
        }
        const workspaces = provider.get(WorkspacesService);
        list = workspaces.list;
        disconnectWorkspaces = connectWorkspaces(runtime.binding, workspaces);
      })
      .catch(console.warn);
    const disconnectIndex = connectIndex(runtime);
    const start = async () => {
      const cloud = await import('../../core/src/modules/cloud');
      if (!active) {
        return;
      }
      if (runtime.account === undefined) {
        const { servers$ } = provider.get(cloud.ServersService);
        runtime.grants.appOrigins = () =>
          servers$.value.map(({ baseUrl }) => baseUrl);
      }
      accounts = connectAccounts(runtime, {
        cloud,
        framework: provider,
        reload: () => {
          active = false;
          flushWriters()
            .catch(console.error)
            .then(() => runtime.guard.leave())
            .then(() => location.reload())
            .catch(console.error);
        },
        onDataAccount(account, flavour) {
          const workspaces = (list?.workspaces$.value ?? [])
            .filter(workspace => workspace.flavour === flavour)
            .map(({ id }) => id);
          const current = runtime.binding.workspace?.id;
          offerSharedData(
            runtime,
            account,
            [...new Set(current ? [current, ...workspaces] : workspaces)],
            () => {
              runtime.unsavedWork.reload().catch(console.error);
            }
          ).catch(console.warn);
        },
      });
      if (!(await accounts.ready) || !active) {
        return;
      }
      await runtime.start();
      if (active && !isDeployment()) {
        updates = connectUpdates(runtime, () => openPluginSettings());
      }
    };
    start().catch(console.error);
    return () => {
      active = false;
      updates?.dispose();
      accounts?.dispose();
      disconnectWorkspaces?.();
      rootServices = undefined;
      disconnectIndex();
    };
  }, [provider]);
  return host?.entries.size ? (
    <>
      <style>{markerStyle}</style>
      {accessCommands && (
        <DeploymentAccess runtime={host} commands={accessCommands} />
      )}
    </>
  ) : null;
}

/** Without a workbench, the page has to pass `openNote`. */
export function usePluginWorkspace(
  workspace: unknown,
  openNote?: Host['views']['openNote'],
  jumpWorkspace?: WorkspaceJump
) {
  useEffect(() => {
    if (!workspace || !jumpWorkspace || !host) return;
    const { binding } = host;
    binding.jumpWorkspace = jumpWorkspace;
    return () => {
      if (binding.jumpWorkspace === jumpWorkspace)
        binding.jumpWorkspace = undefined;
    };
  }, [workspace, jumpWorkspace]);
  useEffect(() => {
    const views = host?.views;
    if (!views || !openNote) {
      return;
    }
    views.openNote = openNote;
    return () => {
      if (views.openNote === openNote) {
        views.openNote = undefined;
      }
    };
  }, [openNote]);
  useEffect(() => {
    if (!workspace || !host) {
      return;
    }
    if (!isDeployment() && comesFromSettings()) {
      openPluginSettings(workspace as Workspace).catch(console.warn);
    }
    const { binding } = host;
    // Administrators can manage policy even with no installed extensions.
    const removed =
      !host.entries.size && !host.withdrawn.size
        ? listen(
            () => (workspace as Workspace).id,
            () => [],
            { storage: host.storage }
          )
        : undefined;
    // A child document can mount first. Keep its selection and permissions.
    if (binding.displayedWorkspace !== workspace) {
      binding.set(workspace as Workspace);
    }
    return () => {
      removed?.();
      if (binding.displayedWorkspace === workspace) {
        binding.set();
      }
    };
  }, [workspace]);
}

export function PluginDocument({
  workspace,
  id,
  readonly,
  reason,
  overlay = false,
}: {
  workspace: unknown;
  id: string;
  readonly: boolean;
  /** Why it is, for plugins that explain it to the user. */
  reason?: ReadonlyReason;
  overlay?: boolean;
}) {
  const provider = useFramework();
  const view = useRef<ReturnType<NonNullable<typeof views>['show']>>(undefined);
  const readOnlyRef = useRef({ readonly, reason });
  readOnlyRef.current = { readonly, reason };
  useEffect(() => {
    if (!host?.entries.size || !views) {
      return;
    }
    const shown = views.show({
      provider,
      workspace: workspace as Workspace,
      id,
      ...readOnlyRef.current,
      overlay,
    });
    view.current = shown;
    return () => {
      view.current = undefined;
      shown.dispose();
    };
  }, [provider, workspace, id, overlay]);
  useEffect(() => {
    view.current?.setReadonly(readonly, reason);
    editor?.refresh();
  }, [provider, workspace, id, readonly, reason]);
  return null;
}
