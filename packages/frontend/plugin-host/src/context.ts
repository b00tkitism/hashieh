import { aiContext } from './ai';
import { AIError } from './ai-error';
import type { AIReviewRequest } from './ai-proposals';
import { toolContext } from './ai-tool-context';
import { pluginAssets } from './assets';
import { dataAPI } from './data';
import { markdownViews } from './doc-convert';
import { PluginError } from './errors';
import { platformFiles } from './files';
import type { Host } from './host';
import { i18nAPI, Translations } from './i18n';
import { noteOpener } from './input-shared';
import { abortable } from './lifetime';
import { localStorageAPI } from './local';
import { pluginLog } from './log';
import { moduleVersions } from './module-versions';
import { networkAPI, type NetworkOptions } from './net';
import { openExternal } from './oauth';
import { platformUI } from './platform-ui';
import type { AddedCommand, Entry, Handler, Mount, Options } from './plugin';
import type { PluginPreferences } from './preferences';
import { schedules } from './schedule';
import { features, type SdkVersion } from './sdk-version';
import { searchAPI } from './search-api';
import { executeFor, services } from './services';
import { checkName } from './timings';
import { ui } from './ui';
import { offerUnsavedChanges } from './unsaved-work';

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
  const { reads, reviewed, ...data } = dataAPI(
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
    host.extensions.contributions.get(entry)
  );
  const actions = host.actions.context(
    key => host.ownsCommand(entry, key),
    host.binding,
    lifetime,
    check,
    () => host.nativeCommands()
  );
  const { run, runScheduled } = entry.tasks.context(lifetime);
  const search = searchAPI(host, entry, options, check);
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
  const storage = {
    ...data.storage,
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
    device: preferences.deviceStorage(id, lifetime, check, changed =>
      host.grants.watch(entry, changed)
    ),
  };
  const network: NetworkOptions = {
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
    openExternal(url, options.platform, options.openExternal);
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
      supports: (feature: string) => features.has(feature),
      get shared() {
        return host.isShared;
      },
      modules: moduleVersions(options.version) as Readonly<
        Record<string, string>
      >,
    }),
    signal: lifetime.signal,
    ai: {
      ...ai.api,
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
    ...platformFiles(lifetime, options.nativeSave),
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
    docs: { ...data.docs, references: search.references },
    storage,
    commands: {
      ...actions.commands,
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
      secrets.pin
    ),
    settings,
    permissions: host.grants.context(entry, checkInteractive),
    net: networkAPI(network),
    search: {
      query: search.query,
      onDidChangeIndex: search.onDidChangeIndex,
      registerContentProvider: search.registerContentProvider,
      semantic: ai.semantic,
    },
    ui: {
      ...ui(
        lifetime,
        host.actions.anchor,
        host.binding.activeChanged.subscribe,
        {
          ...preferences.draftStorage(id),
          hold: label => host.unsavedWork.hold(manifest, label),
        }
      ),
      ...platformUI(lifetime),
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
