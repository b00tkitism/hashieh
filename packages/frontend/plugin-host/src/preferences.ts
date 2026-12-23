import { gt, lt, valid } from 'semver';
import type { YMapEvent } from 'yjs';

import { PluginError, storageError } from './errors';
import { copy, type Json } from './json';
import { type Lifetime, Signal } from './lifetime';
import type { AccountStorage, Entry, Options } from './plugin';
import type { WorkspaceBinding } from './workspace';

type Settings = Record<string, Json>;

function isSettings(value: unknown): value is Settings {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The version that saved a plugin's workspace settings is kept next to them. A
 * plugin ID has no "@", and clients that do not know the key ignore it.
 */
const versionKey = (id: string) => `${id}@version`;

export type Activation = {
  activationReason: 'install' | 'update' | 'rollback' | 'startup';
  /** Always there, so that plugins can look for it. */
  previousVersion: string | undefined;
};

/** Settings as a plugin sees them. */
type Read = {
  settings: Settings;
  /** Saved values that the current schema rejects, by property. */
  rejected: Settings;
};

function parse(raw: string | null): Settings {
  if (raw !== null) {
    try {
      const record = JSON.parse(raw);
      if (isSettings(record)) {
        return record;
      }
    } catch {
      // A subsequent save can replace the malformed record.
    }
  }
  return {};
}

export class PluginPreferences {
  private readonly changed = new Signal<{
    id: string;
    key: string;
    workspace: boolean;
  }>();
  private readonly deviceChanged = new Signal<{ id: string; keys: string[] }>();

  private readonly migrated = new WeakMap<
    Entry,
    Map<boolean, { from: string; values: Settings }>
  >();

  /** Whether the plugin has workspace.write now. */
  mayShare: (entry: Entry) => boolean = () => false;

  constructor(
    private readonly storage: Options['storage'],
    private readonly binding: WorkspaceBinding,
    private readonly update: () => void,
    private readonly dataStorage?: Options['dataStorage']
  ) {
    this.data.watch?.((key, previous, next) => {
      const id = /^plugin:(.+):device$/.exec(key)?.[1];
      // Without a new value the plugin was removed.
      if (id && next !== null) {
        this.emitDevice(id, parse(previous), parse(next));
        this.update();
      }
    });
  }

  private get data(): AccountStorage & Pick<Options['storage'], 'watch'> {
    return this.dataStorage ?? this.storage;
  }

  private emitChanges(
    id: string,
    previous: Settings,
    next: Settings,
    workspace: boolean
  ) {
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    for (const key of keys) {
      if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) {
        this.changed.emit({ id, key, workspace });
      }
    }
  }

  switchAccount(ids: Iterable<string>, apply: () => void) {
    const previous = Array.from(ids, id => ({
      id,
      values: this.device(id).entries(),
    }));
    apply();
    for (const { id, values } of previous) {
      this.emitDevice(id, values, this.device(id).entries());
    }
    this.update();
  }

  private emitDevice(id: string, previous: Settings, next: Settings) {
    const settings = (values: Settings) =>
      isSettings(values.settings) ? values.settings : {};
    this.emitChanges(id, settings(previous), settings(next), false);
    const keys = [
      ...new Set([...Object.keys(previous), ...Object.keys(next)]),
    ].filter(
      key =>
        key.startsWith('data:') &&
        JSON.stringify(previous[key]) !== JSON.stringify(next[key])
    );
    if (keys.length) {
      this.deviceChanged.emit({ id, keys: keys.map(key => key.slice(5)) });
    }
  }

  observeWorkspace() {
    const settings = this.binding
      .require()
      .rootYDoc.getMap<Settings>('plugin-settings');
    const observe = (event: YMapEvent<Settings>) => {
      for (const id of event.keysChanged) {
        if (id.endsWith('@version')) {
          continue;
        }
        const previous = event.changes.keys.get(id)?.oldValue ?? {};
        this.emitChanges(id, previous, settings.get(id) ?? {}, true);
      }
      this.update();
    };
    settings.observe(observe);
    const unsubscribe = this.binding.closed.subscribe(() => {
      unsubscribe();
      settings.unobserve(observe);
    });
  }

  private key(id: string) {
    return 'plugin:' + id + ':';
  }

  clearDeviceData(id: string) {
    for (const name of ['device', 'activated']) {
      const key = this.key(id) + name;
      if (this.dataStorage) {
        this.dataStorage.forget(key);
      } else {
        this.storage.removeItem(key);
      }
    }
    this.storage.removeItem(this.key(id) + 'failures');
  }

  failures(id: string) {
    return Number(this.storage.getItem(this.key(id) + 'failures')) || 0;
  }

  record(entry: Entry, count: number) {
    try {
      this.storage.setItem(
        this.key(entry.manifest.id) + 'failures',
        String(count)
      );
    } catch (err) {
      console.warn(err);
    }
  }

  /**
   * Why the plugin starts, compared with the last revision that started
   * successfully for this account.
   */
  activation({ manifest, source }: Entry): Activation {
    const last = parse(this.data.getItem(this.key(manifest.id) + 'activated'));
    const { approval, version } = last;
    if (typeof version !== 'string' || !valid(version)) {
      return { activationReason: 'install', previousVersion: undefined };
    }
    if (approval === source.approval) {
      return { activationReason: 'startup', previousVersion: undefined };
    }
    return {
      activationReason: lt(manifest.version, version) ? 'rollback' : 'update',
      previousVersion: version,
    };
  }

  recordActivation({ manifest, source }: Entry) {
    const key = this.key(manifest.id) + 'activated';
    const value = JSON.stringify({
      approval: source.approval,
      version: manifest.version,
    });
    try {
      if (this.data.getItem(key) !== value) {
        this.data.setItem(key, value);
      }
    } catch (error) {
      // The next start reports the same reason again.
      console.warn(error);
    }
  }

  private device(id: string, account?: string) {
    const storageKey = this.key(id) + 'device';
    const read = () => parse(this.data.getItem(storageKey, account));
    const write = (values: Settings) => {
      try {
        this.data.setItem(storageKey, JSON.stringify(values), account);
      } catch (error) {
        throw storageError(error);
      }
    };
    function get(key: string) {
      const values = read();
      return Object.hasOwn(values, key) ? values[key] : undefined;
    }
    return {
      get,
      set: (key: string, value: Json) => {
        write({ ...read(), [key]: copy(value) });
      },
      update: (values: Settings) => write({ ...read(), ...copy(values) }),
      delete: (key: string) => {
        const values = read();
        delete values[key];
        write(values);
      },
      entries: read,
    };
  }

  /** What is saved, unchanged, and which version of the plugin saved it. */
  private saved({ manifest: { id } }: Entry, workspace: boolean) {
    let values: unknown;
    let version: unknown;
    if (workspace) {
      const map = this.binding
        .require()
        .rootYDoc.getMap<unknown>('plugin-settings');
      values = map.get(id);
      version = map.get(versionKey(id));
    } else {
      const device = this.device(id).entries();
      values = device.settings;
      version = device.settingsVersion;
    }
    return {
      values: isSettings(values) ? copy(values) : {},
      // Older hosts did not save the version.
      version:
        typeof version === 'string' && valid(version) ? version : '0.0.0',
    };
  }

  /**
   * Let a newer version of the plugin convert what an older one saved. The
   * saved values stay as they are until the next change, because an older
   * version, here after a rollback or on another device, may still read them.
   */
  private migrate(entry: Entry, workspace: boolean): Settings {
    const { values, version } = this.saved(entry, workspace);
    const convert = entry.plugin?.migrateSettings;
    if (
      !convert ||
      !Object.keys(values).length ||
      !gt(entry.manifest.version, version)
    ) {
      return values;
    }
    const from = JSON.stringify([version, values]);
    const cache = this.migrated.get(entry) ?? new Map();
    this.migrated.set(entry, cache);
    let last = cache.get(workspace);
    if (last?.from !== from) {
      last = { from, values };
      // Before the call, so that a broken one runs and is reported once.
      cache.set(workspace, last);
      try {
        const result: unknown = convert(copy(values), version);
        if (!isSettings(result) || typeof result.then === 'function') {
          throw new PluginError(
            'invalid',
            'migrateSettings must return an object of settings'
          );
        }
        last.values = copy(result);
      } catch (error) {
        entry.problems.report('migrateSettings', error);
      }
    }
    return copy(last.values);
  }

  /** A saved value of the wrong type reads as its default. */
  private read(entry: Entry, workspace: boolean): Read {
    const settings = this.migrate(entry, workspace);
    const original = copy(settings);
    const rejected: Settings = {};
    const { validate } = entry;
    if (!validate || validate(settings)) {
      return { settings, rejected };
    }
    for (const { instancePath, keyword, params } of validate.errors ?? []) {
      const [, path] = instancePath.split('/');
      const key: unknown =
        path === undefined
          ? keyword === 'additionalProperties'
            ? params.additionalProperty
            : undefined
          : path.replace(/~1/g, '/').replace(/~0/g, '~');
      if (typeof key === 'string' && Object.hasOwn(settings, key)) {
        delete settings[key];
        if (Object.hasOwn(original, key)) {
          rejected[key] = original[key];
        }
      }
    }
    // Fills in the defaults of what was just removed.
    validate(settings);
    return { settings, rejected };
  }

  settings(entry: Entry, workspace: boolean) {
    return this.read(entry, workspace).settings;
  }

  save(entry: Entry, values: Settings, workspace: boolean) {
    const { id, version } = entry.manifest;
    const data = copy(values);
    if (entry.validate && !entry.validate(data)) {
      throw new PluginError('invalid', JSON.stringify(entry.validate.errors));
    }
    if (workspace && !this.mayShare(entry)) {
      throw new PluginError('missing_capability', 'Requires workspace.write');
    }
    const { settings: previous, rejected } = this.read(entry, workspace);
    const next = copy(data);
    // Saving another setting must not destroy a value that only this version
    // cannot read.
    for (const [key, value] of Object.entries(rejected)) {
      if (same(next[key], previous[key])) {
        next[key] = value;
      }
    }
    if (workspace) {
      // The Yjs observer publishes changes for local and remote writes.
      const { rootYDoc } = this.binding.writable();
      const map = rootYDoc.getMap<Settings | string>('plugin-settings');
      rootYDoc.transact(() => {
        // Always both. If two versions save at once, Yjs then keeps the values
        // and the version of the same one.
        map.set(id, next);
        map.set(versionKey(id), version);
      });
      return;
    }

    this.device(id).update({ settings: next, settingsVersion: version });
    this.emitChanges(id, previous, data, false);
    this.update();
  }

  context(entry: Entry, checkInstallation: () => void) {
    const { lifetime, manifest, source } = entry;
    const read = (key: string, workspace: boolean) => {
      checkInstallation();
      const values = this.settings(entry, workspace);
      return Object.hasOwn(values, key) ? values[key] : undefined;
    };

    return {
      set: (key: string, value: Json, scope = 'user') => {
        lifetime.assertActive();
        checkInstallation();
        if (
          !source.schema?.properties ||
          !Object.hasOwn(source.schema.properties, key)
        ) {
          throw new PluginError('invalid', `Undeclared setting ${key}`);
        }
        const workspace = scope === 'workspace';
        this.save(
          entry,
          { ...this.settings(entry, workspace), [key]: value },
          workspace
        );
      },
      get: (key: string, scope = 'user') => {
        lifetime.assertActive();
        return read(key, scope === 'workspace');
      },
      onDidChange: (
        key: string,
        callback: (value: Json | undefined) => void,
        scope = 'user'
      ) => {
        lifetime.assertActive();
        const workspace = scope === 'workspace';
        const notify = lifetime.timed('event:settings', callback);
        // A converted setting can depend on saved values with other names.
        const converts = !!entry.plugin?.migrateSettings;
        const current = () => {
          try {
            return JSON.stringify(this.settings(entry, workspace)[key]);
          } catch {
            // No workspace is open yet.
            return undefined;
          }
        };
        let last = current();
        const subscriptions = [
          this.binding.opened.subscribe(() => {
            if (workspace) {
              last = current();
            }
          }),
          this.changed.subscribe(event => {
            if (
              event.id !== manifest.id ||
              event.workspace !== workspace ||
              !(converts || event.key === key)
            ) {
              return;
            }
            const value = read(key, workspace);
            const text = JSON.stringify(value);
            if (text === last) {
              return;
            }
            last = text;
            return notify(value);
          }),
        ];
        return lifetime.add(
          () => subscriptions.forEach(unsubscribe => unsubscribe()),
          'event:settings'
        );
      },
    };
  }

  /** When scheduled tasks last ran. Removed with the plugin's device data. */
  scheduleStorage(id: string, account: string) {
    const { get, set } = this.device(id, account);
    return {
      get: (key: string) => get('schedule:' + key),
      set: (key: string, value: Json) => set('schedule:' + key, value),
    };
  }

  deviceStorage(
    id: string,
    lifetime: Lifetime,
    check: (capability: string) => void
  ) {
    const device = this.device(id);
    return {
      entries: () => {
        check('storage');
        return Object.fromEntries(
          Object.entries(device.entries())
            .filter(([k]) => k.startsWith('data:'))
            .map(([k, v]) => [k.slice(5), v])
        );
      },
      onDidChange: (fn: (keys: string[]) => void) => {
        check('storage');
        const notify = lifetime.timed('event:storage.device', fn);
        return lifetime.add(
          this.deviceChanged.subscribe(event => {
            if (event.id === id) {
              return notify([...event.keys]);
            }
          }),
          'event:storage.device'
        );
      },
      get: (key: string) => {
        check('storage');
        return device.get('data:' + key);
      },
      set: (key: string, value: Json) => {
        check('storage');
        device.set('data:' + key, value);
        this.deviceChanged.emit({ id, keys: [key] });
      },
      delete: (key: string) => {
        check('storage');
        device.delete('data:' + key);
        this.deviceChanged.emit({ id, keys: [key] });
      },
    };
  }
}
