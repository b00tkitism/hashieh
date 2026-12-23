import { gt, lt, valid } from 'semver';

import { PluginError, storageError } from './errors';
import { copy, type Json, stableText } from './json';
import { assertSynchronous, type Lifetime, Signal } from './lifetime';
import type { AccountStorage, Entry, Options } from './plugin';
import { describeErrors, secretNames, settingOf } from './settings-schema';
import {
  isSettings,
  observeShared,
  readShared,
  same,
  type Saved,
  savedVersion,
  type Settings,
  sharedState,
  writeShared,
} from './shared-settings';
import type { WorkspaceBinding } from './workspace';

export type Activation = {
  activationReason: 'install' | 'update' | 'rollback' | 'startup';
  /** Always there, so that plugins can look for it. */
  previousVersion: string | undefined;
};

/** Settings as a plugin sees them. */
type Read = {
  /** What the changes of the workspace settings began with. */
  start: Settings;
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
    /** Without a name, any of them may have changed. */
    key?: string;
    workspace: boolean;
  }>();
  private readonly deviceChanged = new Signal<{
    id: string;
    keys: string[];
    local: boolean;
  }>();

  private readonly migrated = new WeakMap<
    Entry,
    { workspace: boolean; version: string; from: string; values?: Settings }[]
  >();

  /** The last result of migrate() for a workspace, and what it was made from. */
  private readonly merged = new WeakMap<
    Entry,
    { from: unknown[]; start: Settings; settings: Settings }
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

  private emitChanges(id: string, previous: Settings, next: Settings) {
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    for (const key of keys) {
      if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) {
        this.changed.emit({ id, key, workspace: false });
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
    this.emitChanges(id, settings(previous), settings(next));
    const keys = [
      ...new Set([...Object.keys(previous), ...Object.keys(next)]),
    ].filter(
      key =>
        key.startsWith('data:') &&
        JSON.stringify(previous[key]) !== JSON.stringify(next[key])
    );
    if (keys.length) {
      this.deviceChanged.emit({
        id,
        keys: keys.map(key => key.slice(5)),
        local: false,
      });
    }
  }

  observeWorkspace() {
    const stop = observeShared(this.binding.require().rootYDoc, ids => {
      ids.forEach(id => this.changed.emit({ id, workspace: true }));
      this.update();
    });
    const unsubscribe = this.binding.closed.subscribe(() => {
      unsubscribe();
      stop();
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
      /** Undefined deletes a key. JSON has no such value. */
      change: (changes: [string, Json | undefined][]) =>
        write({ ...read(), ...Object.fromEntries(changes) } as Settings),
      entries: read,
    };
  }

  /** What is saved, unchanged, and which version of the plugin saved it. */
  private saved({ manifest }: Entry, workspace: boolean) {
    const { id, version } = manifest;
    if (workspace) {
      return readShared(this.binding.require().rootYDoc, id, version);
    }
    const { settings, settingsVersion } = this.device(id).entries();
    const saved: Saved = {
      version: savedVersion(settingsVersion),
      values: isSettings(settings) ? copy(settings) : {},
    };
    return { saved, steps: [] };
  }

  /**
   * Let a newer version of the plugin convert what an older one saved. The
   * saved values stay as they are until the next change, because an older
   * version, here after a rollback or on another device, may still read them.
   * Undefined if it fails, or if the plugin has nothing to convert.
   */
  private converter(entry: Entry, workspace: boolean) {
    const convert = entry.plugin?.migrateSettings;
    const last = this.migrated.get(entry) ?? [];
    // Only what this read uses stays, so that old values do not pile up.
    const used = last.filter(item => item.workspace !== workspace);
    this.migrated.set(entry, used);
    return ({ version, values }: Saved, report = true) => {
      if (!convert || !gt(entry.manifest.version, version)) {
        return undefined;
      }
      const from = JSON.stringify(values);
      const isSame = (item: (typeof last)[number]) =>
        item.workspace === workspace &&
        item.version === version &&
        item.from === from;
      const known = used.find(isSame) ?? last.find(isSame);
      const result = known ?? { workspace, version, from };
      if (!used.includes(result)) {
        // Before the call, so that a broken one runs and is reported once.
        used.push(result);
      }
      if (!known) {
        try {
          const converted: unknown = convert(copy(values), version);
          if (!isSettings(converted) || typeof converted.then === 'function') {
            throw new PluginError(
              'invalid',
              'migrateSettings must return an object of settings'
            );
          }
          result.values = copy(converted);
        } catch (error) {
          if (report) {
            entry.problems.report('migrateSettings', error);
          }
        }
      }
      return copy(result.values);
    };
  }

  /** What members with different versions saved, the last changes on top. */
  private migrate(entry: Entry, workspace: boolean) {
    if (!workspace) {
      return this.merge(entry, workspace);
    }
    const { id } = entry.manifest;
    const from = [
      entry.plugin?.migrateSettings,
      ...sharedState(this.binding.require().rootYDoc, id),
    ];
    let last = this.merged.get(entry);
    if (
      last?.from.length !== from.length ||
      from.some((item, index) => item !== last?.from[index])
    ) {
      last = { from, ...this.merge(entry, workspace) };
      this.merged.set(entry, last);
    }
    return { start: copy(last.start), settings: copy(last.settings) };
  }

  private merge(entry: Entry, workspace: boolean) {
    const { saved, steps } = this.saved(entry, workspace);
    const convert = this.converter(entry, workspace);
    const own = entry.manifest.version;
    const isEmpty = !Object.keys(saved.values).length;
    const start = (isEmpty ? undefined : convert(saved)) ?? saved.values;
    const settings = { ...start };
    const skipped: Record<string, string[]> = {};
    for (const [index, { version, before, after, names }] of steps.entries()) {
      const isLast = !steps.slice(index + 1).some(s => s.version === version);
      const converts = !!entry.plugin?.migrateSettings && gt(own, version);
      const converted = convert({ version, values: after }, isLast);
      if (converts && !converted && !isLast) {
        // Only what comes later completes these settings.
        skipped[version] = [...(skipped[version] ?? []), ...names];
        continue;
      }
      const next = converted ?? after;
      const changed = new Set([...names, ...(skipped[version] ?? [])]);
      delete skipped[version];
      // A conversion can rename a setting, split it or make one out of several.
      if (converted) {
        const previous = convert({ version, values: before }, false);
        // Without earlier ones, all that it makes of the settings is new.
        const isNew = (name: string) =>
          previous
            ? !same(previous[name], next[name])
            : !same(after[name], next[name]);
        Object.keys({ ...previous, ...next })
          .filter(isNew)
          .forEach(name => changed.add(name));
      }
      for (const name of changed) {
        if (Object.hasOwn(next, name)) {
          settings[name] = next[name];
        } else {
          delete settings[name];
        }
      }
    }
    return { start: copy(start), settings: copy(settings) };
  }

  /** A saved value of the wrong type reads as its default. */
  private read(entry: Entry, workspace: boolean): Read {
    const { start, settings } = this.migrate(entry, workspace);
    // From a version that did not call them secret. The next save drops them.
    secretNames(entry.source.schema).forEach(key => delete settings[key]);
    const original = copy(settings);
    const rejected: Settings = {};
    const { validate } = entry;
    if (!validate || validate(settings)) {
      return { start, settings, rejected };
    }
    for (const error of validate.errors ?? []) {
      const key = settingOf(error);
      if (key !== undefined && Object.hasOwn(settings, key)) {
        delete settings[key];
        if (Object.hasOwn(original, key)) {
          rejected[key] = original[key];
        }
      }
    }
    // Fills in the defaults of what was just removed.
    validate(settings);
    return { start, settings, rejected };
  }

  settings(entry: Entry, workspace: boolean) {
    return this.read(entry, workspace).settings;
  }

  save(entry: Entry, values: Settings, workspace: boolean) {
    const { id, version } = entry.manifest;
    const data = copy(values);
    if (entry.validate && !entry.validate(data)) {
      throw new PluginError('invalid', describeErrors(entry.validate.errors));
    }
    const secrets = secretNames(entry.source.schema);
    if (secrets.some(key => Object.hasOwn(data, key))) {
      throw new PluginError('invalid', 'Secret settings belong in ctx.secrets');
    }
    if (workspace && !this.mayShare(entry)) {
      throw new PluginError('missing_capability', 'Requires workspace.write');
    }
    const { start, settings: previous, rejected } = this.read(entry, workspace);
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
      // The defaults are part of what this version began with.
      entry.validate?.(start);
      writeShared(this.binding.writable().rootYDoc, id, version, {
        start,
        previous: { ...previous, ...rejected },
        values: next,
        // Not those that only got their default.
        names: [...Object.keys(previous), ...Object.keys(data)].filter(
          key => !same(previous[key], data[key])
        ),
        secrets,
      });
      return;
    }

    this.device(id).update({ settings: next, settingsVersion: version });
    this.emitChanges(id, previous, data);
    this.update();
  }

  context(entry: Entry, checkInstallation: () => void) {
    const { lifetime, manifest, source } = entry;
    const checkKey = (key: string) => {
      if (secretNames(source.schema).includes(key)) {
        throw new PluginError(
          'invalid',
          `The setting ${key} is a secret. Use ctx.secrets`
        );
      }
    };
    const read = (key: string, workspace: boolean) => {
      checkInstallation();
      checkKey(key);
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
        checkKey(key);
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
        checkKey(key);
        const workspace = scope === 'workspace';
        const notify = lifetime.timed('event:settings', callback);
        // A converted setting can depend on saved values with other names.
        const converts = !!entry.plugin?.migrateSettings;
        const current = () => {
          try {
            return stableText(this.settings(entry, workspace)[key]);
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
              !(converts || event.key === undefined || event.key === key)
            ) {
              return;
            }
            const value = read(key, workspace);
            const text = stableText(value);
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
    /** What the running transaction has changed. */
    let draft: Map<string, Json | undefined> | undefined;
    const entries = (): Settings =>
      Object.fromEntries(
        Object.entries(device.entries())
          .filter(([key]) => key.startsWith('data:'))
          .map(([key, value]) => [key.slice(5), value])
      );
    const changed = (keys: string[]) => {
      if (keys.length) {
        this.deviceChanged.emit({ id, keys, local: true });
      }
    };
    const save = (changes: Map<string, Json | undefined>) => {
      if (draft) {
        for (const [key, value] of changes) {
          draft.set(key, value);
        }
        return;
      }
      if (changes.size) {
        device.change(
          [...changes].map(([key, value]) => ['data:' + key, value])
        );
        changed([...changes.keys()]);
      }
    };
    const current = () => {
      const values = entries();
      for (const [key, value] of draft ?? []) {
        if (value === undefined) {
          delete values[key];
        } else {
          values[key] = value;
        }
      }
      return values;
    };
    return {
      get canWrite() {
        try {
          check('storage');
          return true;
        } catch {
          return false;
        }
      },
      entries: () => {
        check('storage');
        return copy(current());
      },
      onDidChange: (
        fn: (keys: string[], change: { local: boolean }) => void
      ) => {
        check('storage');
        const notify = lifetime.timed('event:storage.device', fn);
        return lifetime.add(
          this.deviceChanged.subscribe(event => {
            if (event.id === id) {
              return notify([...event.keys], { local: event.local });
            }
          }),
          'event:storage.device'
        );
      },
      get: (key: string) => {
        check('storage');
        return draft?.has(key)
          ? copy(draft.get(key))
          : device.get('data:' + key);
      },
      set: (key: string, value: Json) => {
        check('storage');
        save(new Map([[key, copy(value)]]));
      },
      delete: (key: string) => {
        check('storage');
        save(new Map([[key, undefined]]));
      },
      clear: () => {
        check('storage');
        save(new Map(Object.keys(current()).map(key => [key, undefined])));
      },
      transact: (fn: () => unknown) => {
        check('storage');
        if (draft) {
          throw new PluginError('invalid', 'Nested transaction');
        }
        const changes = (draft = new Map<string, Json | undefined>());
        try {
          assertSynchronous(fn(), 'Transactions');
        } finally {
          draft = undefined;
        }
        save(changes);
      },
    };
  }
}
