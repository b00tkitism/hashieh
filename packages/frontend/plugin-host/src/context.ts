import { auditExternal, auditNetwork, auditSignIn } from './access-audit';
import { accessAPI } from './access-control';
import { accessibilityUI } from './accessibility';
import { aiContext } from './ai';
import { aiConversationsAPI } from './ai-conversations';
import { AIError } from './ai-error';
import { aiInterfaceAPI } from './ai-interface';
import type { AIReviewRequest } from './ai-proposals';
import { toolContext } from './ai-tool-context';
import { allDocsAPI } from './all-docs';
import { pluginAssets } from './assets';
import { calendarAPI } from './calendar';
import { dataAPI } from './data';
import {
  type DatabaseAction,
  registerDatabaseAction,
} from './database-actions';
import { databaseDiscoveryAPI } from './database-discovery';
import { databaseInteractionAPI } from './database-interaction';
import { desktopBackupsAPI } from './desktop-backups';
import { directoriesAPI } from './directories';
import { markdownViews } from './doc-convert';
import { documentAccessAPI } from './document-access';
import { documentHeaderAPI } from './document-header';
import { PluginError } from './errors';
import { maxFeatureNames, queriedFeatures } from './feature-compatibility';
import { platformFiles } from './files';
import type { Host } from './host';
import { i18nAPI, Translations } from './i18n';
import { inboxAPI } from './inbox';
import { noteOpener } from './input-shared';
import { integrationsAPI } from './integrations';
import { invitationLinksAPI } from './invitation-links';
import { abortable } from './lifetime';
import { localStorageAPI } from './local';
import { pluginLog } from './log';
import { membershipAPI } from './membership';
import { mentionsAPI } from './mentions';
import { mobileActionsAPI } from './mobile-actions';
import { moduleVersions } from './module-versions';
import { nativeActionsAPI } from './native-actions';
import { nativeCommandsAPI } from './native-commands';
import { nativePreviewsAPI } from './native-previews';
import { networkAPI, type NetworkOptions } from './net';
import { openExternal } from './oauth';
import { pageHistoryAPI } from './page-history';
import { peopleAPI } from './people-picker';
import { permanentDeletion } from './permanent-deletion';
import { platformUI } from './platform-ui';
import type { AddedCommand, Entry, Handler, Mount, Options } from './plugin';
import type { PluginPreferences } from './preferences';
import { publicLinksAPI } from './public-links';
import { runtimeDiagnosticsAPI } from './runtime-diagnostics';
import { schedules } from './schedule';
import { features, type SdkVersion } from './sdk-version';
import { searchAPI } from './search-api';
import { executeFor, services } from './services';
import { settingsNavigation } from './settings-navigation';
import { sharedTargets } from './shared-controls-targets';
import { registerSidebarTree } from './sidebar-tree';
import { syncDiagnosticsAPI } from './sync-diagnostics';
import { systemShortcutsAPI } from './system-shortcuts';
import { checkName } from './timings';
import { ui } from './ui';
import { offerUnsavedChanges } from './unsaved-work';
import { instancesAPI } from './watch-editors';
import type { WorkspaceInfo } from './workspace';

export function createContext(
  host: Host,
  entry: Entry,
  options: Options,
  preferences: PluginPreferences
) {
  const { manifest, lifetime } = entry;
  const { id } = manifest;
  const installation = entry.installation;
  const checkInstallation = () => {
    if (options.storage.getItem(`installation:${id}`) !== installation) {
      throw new PluginError(
        'disposed',
        'Plugin installation changed. Reload to retry.'
      );
    }
  };
  // A tool's handler reads through a context of its own. Everything else that
  // the plugin does meanwhile, such as saving a draft, goes on as usual.
  const checkCaller = () => {
    if (host.ai.isRunning()) {
      throw new PluginError(
        'permission_denied',
        'An AI tool can only read, through the context that run() receives'
      );
    }
  };
  const check = (capability?: string) => {
    lifetime.assertActive();
    if (capability) {
      checkCaller();
      if (capability === 'storage') {
        checkInstallation();
      }
      host.grants.check(entry, capability);
    }
  };
  const checkInteractive = () => {
    check();
    checkCaller();
  };
  const collaboration = {
    host,
    entry,
    check: (capability: string) => {
      check(capability);
      checkInstallation();
    },
  };
  const {
    reads,
    reviewed,
    clipboardTransfer,
    archiveAPI,
    workbenchRequests,
    menuRegistration,
    ...data
  } = dataAPI(
    host.binding,
    id,
    lifetime,
    check,
    [
      ...manifest.capabilities,
      ...(manifest.optionalCapabilities ?? []),
    ].includes('workspace.write'),
    () => host.grants.has(entry, 'workspace.write'),
    changed => host.grants.watch(entry, changed),
    collaboration,
    host.extensions.contributions.get(entry),
    options.confirmChange,
    options.nativeSave
  );
  const actions = host.actions.context(
    key => host.ownsCommand(entry, key),
    host.binding,
    lifetime,
    check,
    () => host.nativeCommands()
  );
  const { run, runScheduled } = entry.tasks.context(lifetime);
  const search = searchAPI(host, entry, options, check, collaboration);
  const ai = aiContext(host, entry, options);
  const secrets = host.secrets.context(
    id,
    lifetime,
    () => check('storage'),
    checkInstallation
  );
  const settings = preferences.context(entry, () => {
    checkInteractive();
    checkInstallation();
  });
  const deviceStorage = () =>
    preferences.deviceStorage(id, lifetime, check, changed =>
      host.grants.watch(entry, changed)
    );
  const storage = {
    ...data.storage,
    ...archiveAPI(deviceStorage()),
    local: localStorageAPI(
      () => host.dataAccount,
      id,
      host.binding,
      check,
      lifetime.signal,
      checkInstallation,
      {
        lifetime,
        isApproved: () =>
          entry.source.savedApproval === undefined ||
          entry.source.savedApproval ===
            options.storage.getItem(`enabled:${id}`),
        unsaved: changes =>
          offerUnsavedChanges(
            host.unsavedWork,
            manifest,
            changes,
            options.nativeSave
          ),
      }
    ),
    device: deviceStorage(),
  };
  const sync = syncDiagnosticsAPI(collaboration, options.confirmChange);
  const network: NetworkOptions = {
    audit: auditNetwork(host, entry),
    lifetime,
    platform: options.platform,
    send: options.net,
    check: () => check('net'),
    allowed: url => host.grants.has(entry, url),
    async allow(url, signal) {
      if (!host.grants.has(entry, url)) {
        checkInteractive();
        await abortable(signal, host.grants.request(entry, url));
      }
      return host.grants.signal(entry, url);
    },
    isApp: (url, anyPort) => host.grants.isApp(url, anyPort),
  };
  const toolSources = {
    entry,
    binding: host.binding,
    grants: host.grants,
    allow: host.ai.allow.bind(host.ai),
    docs: reads,
    search,
    storage,
    settings,
    secrets,
    // A document can make the model name a server, so never ask about one.
    net: networkAPI({
      ...network,
      allow: async url => host.grants.signal(entry, url),
    }),
  };

  const openURL = (url: string) =>
    auditExternal(host, entry, url, () =>
      openExternal(url, options.platform, options.openExternal)
    );
  const internals =
    manifest.tier === 'internals'
      ? host.extensions.internals(entry)
      : undefined;
  return {
    i18n: i18nAPI((entry.source.translations ??= new Translations()), lifetime),
    plugin: Object.freeze({
      id,
      version: manifest.version,
      ...preferences.activation(entry),
    }),
    env: Object.freeze({
      platform: options.platform,
      affineVersion: options.version,
      // The contract the plugin was built for, not the host's newest.
      sdkVersion: manifest.sdkVersion as SdkVersion,
      supports: (feature: string) =>
        features.has(feature) &&
        !host.featureOverrides.unsupported?.has(feature),
      compatibility(input: readonly string[]) {
        check();
        const parsed =
          Array.isArray(input) && input.length <= maxFeatureNames
            ? queriedFeatures.safeParse(input)
            : undefined;
        if (!parsed?.success)
          throw new PluginError(
            'invalid',
            'Expected a bounded list of distinct feature names.'
          );
        return host.featureCompatibility(parsed.data);
      },
      get shared() {
        return host.isShared;
      },
      modules: moduleVersions(options.version) as Readonly<
        Record<string, string>
      >,
    }),
    signal: lifetime.signal,
    conversations: aiConversationsAPI(collaboration, options),
    ai: {
      ...ai.api,
      ...aiInterfaceAPI(collaboration, reviewed),
      ...host.ai.context(
        entry,
        call => toolContext(toolSources, call),
        reviewed
      ),
      async review(plan: AIReviewRequest, options?: { signal?: AbortSignal }) {
        checkInteractive();
        if (!host.proposals) {
          throw new AIError('unavailable');
        }
        return host.proposals.request(entry, reviewed, plan, options);
      },
    },
    selection: actions.selection,
    ...pluginAssets(entry, check),
    ...platformFiles(lifetime, options.nativeSave, clipboardTransfer),
    subscriptions: lifetime.subscriptions,
    onDispose: (fn: () => void, label?: string) =>
      lifetime.add(
        fn,
        // Array methods and event emitters pass other values here.
        typeof label === 'string' ? `onDispose:${label}` : 'onDispose'
      ),
    log: pluginLog(id),
    tasks: {
      run,
      ...schedules({
        id,
        lifetime,
        run: runScheduled,
        binding: host.binding,
        account: () => host.dataAccount,
        storage: account => preferences.scheduleStorage(id, account),
      }),
    },
    diagnostics: {
      ...runtimeDiagnosticsAPI(
        collaboration,
        options,
        () => {
          checkInteractive();
          checkInstallation();
        },
        storage.device.entries,
        sync.status
      ),
      measure: <T>(name: string, fn: () => T | Promise<T>) => {
        check();
        return (async () =>
          entry.timings.run(`custom:${checkName(name)}`, fn, 'plugin'))();
      },
      measureSync: <T>(name: string, fn: () => T): T => {
        check();
        return entry.timings.run(`custom:${checkName(name)}`, fn, 'plugin');
      },
      start: (name: string) => {
        check();
        return entry.timings.start(`custom:${checkName(name)}`);
      },
      snapshot: () => {
        check();
        const resources = lifetime.resources();
        return {
          ...entry.tasks.stats(),
          subscriptions: lifetime.subscriptions.length,
          resources,
          workers: resources.worker ?? 0,
          searchProviders: { ...search.problems },
          timings: entry.timings.snapshot(),
        };
      },
    },
    ...data,
    access: accessAPI(collaboration),
    publicLinks: publicLinksAPI(collaboration, options.confirmChange),
    documentAccess: documentAccessAPI(collaboration, options.confirmChange),
    invitationLinks: invitationLinksAPI(collaboration, options.confirmChange),
    membership: membershipAPI(collaboration, options.confirmChange),
    history: pageHistoryAPI(collaboration, options.confirmChange),
    backups: desktopBackupsAPI(collaboration),
    calendar: calendarAPI(collaboration),
    systemShortcuts: systemShortcutsAPI(
      collaboration,
      options.systemShortcut,
      options.confirmChange
    ),
    integrations: integrationsAPI(collaboration, options.confirmChange),
    nativeActions: nativeActionsAPI(
      collaboration,
      options.nativeActions,
      options.confirmChange
    ),
    directories: directoriesAPI(collaboration, options.confirmChange),
    sync,
    mobile: mobileActionsAPI(collaboration, options.platform),
    previews: nativePreviewsAPI(collaboration),
    allDocs: allDocsAPI(collaboration),
    documentHeader: documentHeaderAPI(collaboration),
    databaseDiscovery: databaseDiscoveryAPI(collaboration),
    databaseInteraction: databaseInteractionAPI(collaboration),
    inbox: inboxAPI(collaboration),
    mentions: mentionsAPI(collaboration, options.confirmChange),
    people: peopleAPI(collaboration),
    docs: {
      ...data.docs,
      references: search.references,
      requestPermanentDeletion: permanentDeletion(
        collaboration,
        options.confirmChange
      ),
    },
    storage,
    commands: {
      ...actions.commands,
      native: nativeCommandsAPI(host.binding, workbenchRequests, () => {
        checkInteractive();
        checkInstallation();
      }),
      ...host.docMenus.context(manifest.contributes, lifetime),
      register: <Args extends unknown[]>(
        key: string,
        fn: (...args: Args) => unknown
      ) => {
        checkInteractive();
        // The author names the types. Callers and the host pass any value.
        return host.registerHandler(entry, key, fn as Handler);
      },
      add: <Args extends unknown[]>(command: AddedCommand<Args>) => {
        checkInteractive();
        return host.addCommand(entry, command);
      },
      execute: (key: string, ...args: unknown[]) => {
        checkInteractive();
        return executeFor(host, entry, key, args);
      },
    },
    secrets,
    auth: host.auth.context(
      id,
      manifest.name,
      lifetime,
      () => {
        checkInteractive();
        check('net');
      },
      secrets.pin,
      auditSignIn(host, entry)
    ),
    settings: { ...settings, ...settingsNavigation(collaboration) },
    permissions: host.grants.context(entry, checkInteractive),
    net: networkAPI(network),
    search: {
      query: search.query,
      onDidChangeIndex: search.onDidChangeIndex,
      registerContentProvider: search.registerContentProvider,
      registerResultProvider: (provider: unknown) =>
        host.globalSearch.register(collaboration, provider),
      semantic: ai.semantic,
    },
    ui: {
      registerMenuAction: menuRegistration(options.platform),
      registerSidebarTree: (ws: WorkspaceInfo, spec: unknown) =>
        registerSidebarTree(collaboration, preferences, ws, spec, () => {
          checkInteractive();
          checkInstallation();
        }),
      registerDatabaseAction: (action: DatabaseAction) =>
        registerDatabaseAction(collaboration, action),
      registerBlockExtras: (
        ws: WorkspaceInfo,
        docId: string,
        extras: unknown
      ) => host.actions.extras.register(collaboration, ws, docId, extras),
      ...ui(
        lifetime,
        host.actions.anchor,
        host.binding.activeChanged.subscribe,
        {
          ...preferences.draftStorage(id),
          hold: label => host.unsavedWork.hold(manifest, label),
        }
      ),
      ...platformUI(lifetime, sharedTargets(collaboration)),
      ...accessibilityUI(collaboration, () => {
        checkInteractive();
        checkInstallation();
      }),
      openExternal: (url: string) => {
        checkInteractive();
        openURL(url);
      },
      renderMarkdown: markdownViews(
        { binding: host.binding, lifetime, check },
        openURL
      ),
      unsavedWork: (label: string) => {
        check();
        if (typeof label !== 'string' || !label.trim()) {
          throw new PluginError('invalid', 'Unsaved work needs a label');
        }
        const release = host.unsavedWork.hold(manifest, label);
        return lifetime.add(release, 'unsaved-work');
      },
      decorateText: host.decorations.register.bind(host.decorations, lifetime),
      registerBlockMarkers: actions.registerBlockMarkers,
      views: host.views.context(entry, check),
      slots: {
        register: (key: string, fn: Mount) => {
          check();
          const declaration = manifest.contributes.slots.find(
            slot => slot.id === key || slot.slot === key
          );
          // Slot IDs only have to be unique within one plugin.
          const registration = `${id}/${declaration?.id}`;
          if (!declaration || host.slots.has(registration)) {
            throw new PluginError(
              'invalid',
              `Undeclared or duplicate slot ${key}`
            );
          }
          host.slots.set(registration, {
            owner: entry,
            slot: declaration.slot,
            fn: lifetime.timed(`slot:${declaration.id.slice(0, 150)}`, fn),
          });
          host.update();
          return lifetime.add(() => {
            host.slots.delete(registration);
            host.update();
          }, 'slot');
        },
      },
    },
    plugins: {
      ...services(host, entry, checkInteractive),
      exports: (dependency: string) => {
        checkInteractive();
        if (!Object.hasOwn(manifest.dependencies, dependency)) {
          throw new PluginError(
            'invalid',
            `Undeclared dependency ${dependency}`
          );
        }
        return host.entries.get(dependency)?.exports;
      },
    },
    ...internals,
    editor: {
      ...instancesAPI(collaboration),
      registerEditingContext: (input: unknown) =>
        host.input.fields.register(collaboration, input, data.docs.get),
      registerSuggestionGroup: (input: unknown) =>
        host.input.suggestions.register(collaboration, input),
      ...host.input.context(
        {
          lifetime,
          checkWrite: () => check('workspace.write'),
          open: noteOpener(data.docs.get, host.binding),
        },
        checkInteractive
      ),
      // Hooks into the editor itself have the same name there.
      ...internals?.editor,
    },
  };
}
