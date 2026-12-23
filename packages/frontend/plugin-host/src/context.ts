import { aiContext, AIError } from './ai';
import { pluginAssets } from './assets';
import { dataAPI } from './data';
import { PluginError } from './errors';
import { platformFiles } from './files';
import type { Host } from './host';
import type { Json } from './json';
import { abortable } from './lifetime';
import { localStorageAPI } from './local';
import { pluginLog } from './log';
import { networkAPI } from './net';
import { openExternal } from './oauth';
import { platformUI } from './platform-ui';
import type { Entry, Handler, Mount, Options } from './plugin';
import type { PluginPreferences } from './preferences';
import { callSignal, isDenied } from './read-permission';
import { features, type SdkVersion } from './sdk-version';
import type { Request as ContentRequest } from './search';
import { services } from './services';
import { ui } from './ui';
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
  const check = (capability?: string) => {
    lifetime.assertActive();
    if (
      host.ai.isRunning(entry) &&
      (capability === 'storage' || capability === 'workspace.write')
    ) {
      throw new AIError('permission_denied');
    }
    if (capability === 'storage') {
      checkInstallation();
    }
    if (
      capability &&
      !manifest.capabilities.some(value => value === capability)
    ) {
      throw new PluginError(
        'missing_capability',
        `Missing capability: ${capability}`
      );
    }
  };
  const checkInteractive = () => {
    check();
    if (host.ai.isRunning(entry)) {
      throw new AIError('permission_denied');
    }
  };
  const data = dataAPI(
    host.binding,
    id,
    lifetime,
    check,
    manifest.capabilities.includes('workspace.write'),
    host.extensions.contributions.get(entry)
  );
  const actions = host.actions.context(manifest, host.binding, lifetime, check);

  return {
    plugin: { id, version: manifest.version },
    env: Object.freeze({
      platform: options.platform,
      affineVersion: options.version,
      // The contract the plugin was built for, not the host's newest.
      sdkVersion: manifest.sdkVersion as SdkVersion,
      supports: (feature: string) => features.has(feature),
    }),
    signal: lifetime.signal,
    ai: { ...aiContext(host, entry, options), ...host.ai.context(entry) },
    selection: actions.selection,
    ...pluginAssets(entry, check),
    ...platformFiles(lifetime, options.nativeSave),
    subscriptions: lifetime.subscriptions,
    onDispose: lifetime.add,
    log: pluginLog(id),
    tasks: entry.tasks.context(lifetime),
    diagnostics: {
      measure: <T>(name: string, fn: () => T | Promise<T>) => {
        check();
        return entry.timings.measure(`custom:${name}`, fn);
      },
      snapshot: () => {
        check();
        return {
          ...entry.tasks.stats(),
          subscriptions: lifetime.subscriptions.length,
          timings: entry.timings.snapshot(),
        };
      },
    },
    ...data,
    storage: {
      ...data.storage,
      local: localStorageAPI(
        () => host.dataAccount,
        id,
        host.binding,
        check,
        lifetime.signal,
        checkInstallation
      ),
      device: preferences.deviceStorage(id, lifetime, check),
    },
    commands: {
      ...actions.commands,
      register: (key: string, fn: (...args: Json[]) => unknown) => {
        checkInteractive();
        // Callers pass JSON; the host itself forwards arguments untyped.
        return host.registerHandler(entry, key, fn as Handler);
      },
      execute: (key: string, ...args: unknown[]) => {
        checkInteractive();
        return host.execute(key, ...args);
      },
    },
    secrets: host.secrets.context(
      id,
      lifetime,
      () => check('storage'),
      checkInstallation
    ),
    auth: host.auth.context(id, manifest.name, lifetime, () => {
      checkInteractive();
      check('net');
    }),
    settings: preferences.context(entry, () => {
      checkInteractive();
      checkInstallation();
    }),
    net: networkAPI(lifetime, check),
    search: {
      query: async (
        ws: WorkspaceInfo,
        text: string,
        queryOptions?: { prefer?: 'local' | 'remote'; signal?: AbortSignal }
      ) => {
        check();
        const workspace = host.binding.require(ws);
        if (!options.search) {
          throw new PluginError('unavailable', 'Search unavailable');
        }
        const validate = () => {
          check();
          if (host.binding.workspace !== workspace) {
            throw new PluginError('closed', 'Closed workspace');
          }
        };
        queryOptions?.signal?.throwIfAborted();
        const results = await abortable(
          callSignal(host.binding, lifetime, queryOptions?.signal),
          options.search(ws, text, queryOptions)
        ).catch(error => {
          validate();
          throw error;
        });
        validate();
        return results.filter(
          hit =>
            host.binding.hasDocument(hit.docId) &&
            !isDenied(host.binding, workspace, hit.docId)
        );
      },
      registerContentProvider: (
        fn: (request: ContentRequest) => string | Promise<string>
      ) => {
        check();
        const provider = { owner: entry, fn: fn as Handler };
        host.providers.add(provider);
        const subscription = lifetime.add(() => {
          host.providers.delete(provider);
          host.providerUpdates.emit();
        });
        host.providerUpdates.emit();
        return subscription;
      },
    },
    ui: {
      ...ui(
        lifetime,
        host.actions.anchor,
        host.binding.activeChanged.subscribe
      ),
      ...platformUI(lifetime),
      openExternal: (url: string) => {
        checkInteractive();
        openExternal(url, options.platform, options.openExternal);
      },
      decorateText: host.decorations.register.bind(host.decorations, lifetime),
      registerBlockMarkers: actions.registerBlockMarkers,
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
            fn,
          });
          host.update();
          return lifetime.add(() => {
            host.slots.delete(registration);
            host.update();
          });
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
    ...(manifest.tier === 'internals' ? host.extensions.internals(entry) : {}),
  };
}
