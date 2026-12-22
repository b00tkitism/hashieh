import { aiContext, AIError } from './ai';
import { pluginAssets } from './assets';
import { dataAPI } from './data';
import type { Host } from './host';
import { localStorageAPI } from './local';
import { platformFiles, platformUI } from './platform-ui';
import type { Entry, Handler, Mount, Options } from './plugin';
import type { PluginPreferences } from './preferences';
import { sdkVersion } from './sdk-version';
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
      throw new Error('Plugin installation changed. Reload to retry.');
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
      throw new Error(`Missing capability: ${capability}`);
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
      sdkVersion,
    }),
    signal: lifetime.signal,
    ai: { ...aiContext(host, entry, options), ...host.ai.context(entry) },
    selection: actions.selection,
    ...pluginAssets(entry, check),
    ...platformFiles(lifetime, options.nativeSave),
    subscriptions: lifetime.subscriptions,
    onDispose: lifetime.add,
    log: console,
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
        host.account,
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
      register: (key: string, fn: Handler) => {
        checkInteractive();
        return host.registerHandler(entry, key, fn);
      },
      execute: (key: string, ...args: unknown[]) => {
        checkInteractive();
        return host.execute(key, ...args);
      },
    },
    settings: preferences.context(entry, () => {
      checkInteractive();
      checkInstallation();
    }),
    net: {
      fetch: (url: string, init?: RequestInit) => {
        check('net');
        const signal = init?.signal
          ? AbortSignal.any([lifetime.signal, init.signal])
          : lifetime.signal;
        return fetch(url, { ...init, signal });
      },
    },
    search: {
      query: async (
        ws: WorkspaceInfo,
        text: string,
        queryOptions?: unknown
      ) => {
        check();
        const workspace = host.binding.require(ws);
        if (!options.search) {
          throw new Error('Search unavailable');
        }
        const results = await options.search(ws, text, queryOptions);
        check();
        if (host.binding.workspace !== workspace) {
          throw new Error('Closed workspace');
        }
        return results.filter(hit => host.binding.hasDocument(hit.docId));
      },
      registerContentProvider: (fn: Handler) => {
        check();
        const provider = { owner: entry, fn };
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
      ...ui(lifetime, host.actions.anchor),
      ...platformUI(lifetime),
      decorateText: host.decorations.register.bind(host.decorations, lifetime),
      registerBlockMarkers: actions.registerBlockMarkers,
      slots: {
        register: (key: string, fn: Mount) => {
          check();
          const declaration = manifest.contributes.slots.find(
            slot => slot.id === key || slot.slot === key
          );
          if (!declaration || host.slots.has(declaration.id)) {
            throw new Error(`Undeclared or duplicate slot ${key}`);
          }
          host.slots.set(declaration.id, { owner: entry, fn });
          host.update();
          return lifetime.add(() => {
            host.slots.delete(declaration.id);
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
          throw new Error(`Undeclared dependency ${dependency}`);
        }
        return host.entries.get(dependency)?.exports;
      },
    },
    ...(manifest.tier === 'internals' ? host.extensions.internals(entry) : {}),
  };
}
