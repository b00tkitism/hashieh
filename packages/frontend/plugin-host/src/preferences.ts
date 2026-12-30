import { lt, valid } from 'semver';

import { PluginError, storageError } from './errors';
import { copy, type Json, stableText } from './json';
import { assertSynchronous, type Lifetime, Signal } from './lifetime';
import type { AccountStorage, Entry, Options } from './plugin';
import {
  describeErrors,
  emptySettings,
  secretNames,
  settingOf,
} from './settings-schema';
import {
  type Formats,
  isSettings,
  joined,
  observeShared,
  readShared,
  type Settings,
  settingsIn,
  without,
  writeShared,
} from './shared-settings';
import { type Watch, writableChanges } from './storage-writable';
import type { WorkspaceBinding } from './workspace';

export type Activation = {
  activationReason: 'install' | 'update' | 'rollback' | 'startup';
  /** Always there, so that plugins can look for it. */
  previousVersion: string | undefined;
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

// The settings of the user are in the record of the plugin on this device, one
// object for each format: what older hosts save as `settings` is the first.
const settingsKey = /^settings(?:@([1-9]\d*))?$/;

function readDevice(record: Settings): Formats {
  const formats: Formats = new Map();
  for (const [key, saved] of Object.entries(record)) {
    const [name, format = 1] = settingsKey.exec(key) ?? [];
    if (!name || !isSettings(saved)) {
      continue;
    }
    const { values, removed } = format === 1 ? { values: saved } : saved;
    const changes = {
      ...(isSettings(values) ? values : {}),
      ...(Array.isArray(removed)
        ? Object.fromEntries(removed.map(name => [name, undefined]))
        : {}),
    };
    if (Object.keys(changes).length) {
      formats.set(Number(format), changes);
    }
  }
  return formats;
}

/** Nothing is older than the first format, so it forgets what is removed. */
const deviceRecord = (formats: Formats) =>
  Object.fromEntries(
    Array.from(formats, ([format, values]) =>
      format === 1
        ? ['settings', values]
        : [
            `settings@${format}`,
            {
              values,
              removed: Object.keys(values).filter(
                name => values[name] === undefined
              ),
            },
          ]
    )
  ) as Settings;

const formatOf = ({ manifest }: Entry) => manifest.settingsVersion ?? 1;

export class PluginPreferences {
  private accountRevision = 0;

  /** Any setting may have changed, also those that are converted from it. */
  private readonly changed = new Signal<{ id: string; workspace: boolean }>();
  private readonly deviceChanged = new Signal<{
    id: string;
    keys: string[];
    local: boolean;
  }>();

  /** The last conversion of each format, for the user and for the workspace. */
  private readonly converted = new WeakMap<
    Entry,
    Map<string, { from: string; values: Settings }>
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

  switchAccount(ids: Iterable<string>, apply: () => void) {
    const previous = Array.from(ids, id => ({
      id,
      values: this.device(id).entries(),
    }));
    this.accountRevision++;
    apply();
    for (const { id, values } of previous) {
      this.emitDevice(id, values, this.device(id).entries());
    }
    this.update();
  }

  private emitDevice(id: string, previous: Settings, next: Settings) {
    const settings = (record: Settings) =>
      stableText(deviceRecord(readDevice(record)));
    if (settings(previous) !== settings(next)) {
      this.changed.emit({ id, workspace: false });
    }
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
    for (const name of ['device', 'activated', 'drafts']) {
      const key = this.key(id) + name;
      if (this.dataStorage) {
        this.dataStorage.forget(key);
      } else {
        this.storage.removeItem(key);
      }
    }
    const failures = this.key(id) + 'failures';
    this.storage.removeItem(failures);
    for (const key of this.storage.keys?.() ?? []) {
      if (key.startsWith(failures + ':')) this.storage.removeItem(key);
    }
  }

  private failureKey(id: string, source: Entry['source']) {
    const key = this.key(id) + 'failures';
    // Another tab can still be running a different deployment. Its success
    // must not erase the strikes of the package that is starting here.
    return source.deployment ? key + ':' + source.approval : key;
  }

  failures(id: string, source: Entry['source']) {
    return Number(this.storage.getItem(this.failureKey(id, source))) || 0;
  }

  record(entry: Entry, count: number) {
    try {
      const key = this.failureKey(entry.manifest.id, entry.source);
      if (entry.source.deployment && !count) {
        this.storage.removeItem(key);
      } else {
        this.storage.setItem(key, String(count));
      }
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

  private formats({ manifest: { id } }: Entry, workspace: boolean) {
    return workspace
      ? readShared(this.binding.require().rootYDoc, id)
      : readDevice(this.device(id).entries());
  }

  /** Whether members with a newer version have workspace settings of their own. */
  hasNewer(entry: Entry) {
    const formats = [...this.formats(entry, true).keys()];
    return formats.some(format => format > formatOf(entry));
  }

  /**
   * Let the plugin convert the settings of an older format. They stay saved as
   * they are, for older versions. If it fails, they are used unchanged.
   */
  private convert(
    entry: Entry,
    workspace: boolean,
    values: Settings,
    format: number
  ) {
    const convert = entry.plugin?.migrateSettings;
    if (!convert) {
      return values;
    }
    const cache = this.converted.get(entry) ?? new Map();
    this.converted.set(entry, cache);
    const key = `${workspace}:${format}`;
    const from = JSON.stringify(values);
    if (cache.get(key)?.from !== from) {
      // Before the call, so that a broken one runs and is reported once.
      cache.set(key, { from, values });
      try {
        const converted: unknown = convert(copy(values), format);
        if (!isSettings(converted) || typeof converted.then === 'function') {
          throw new PluginError(
            'invalid',
            'migrateSettings must return an object of settings'
          );
        }
        cache.set(key, { from, values: copy(converted) });
      } catch (error) {
        entry.problems.report('migrateSettings', error);
      }
    }
    return cache.get(key).values;
  }

  /** Without defaults, see settingsIn. */
  private saved(entry: Entry, workspace: boolean) {
    const changes = settingsIn(
      this.formats(entry, workspace),
      formatOf(entry),
      (values, format) => this.convert(entry, workspace, values, format)
    );
    // From a version that did not call them secret. The next save drops them.
    const secrets = secretNames(entry.source.schema);
    return changes.map(item => without(item, secrets));
  }

  /** A saved value of the wrong type reads as an older one or the default. */
  settings(entry: Entry, workspace: boolean): Settings {
    return this.resolve(entry, workspace).values;
  }

  private resolve(entry: Entry, workspace: boolean) {
    const saved = this.saved(entry, workspace);
    const { validate } = entry;
    let settings = joined(saved);
    if (!validate) {
      return { values: settings, saved };
    }
    /** Takes away the newest value of each. Whether there was one. */
    const dropWrong = (from: Record<string, unknown>[]) => {
      let dropped = false;
      for (const key of new Set((validate.errors ?? []).map(settingOf))) {
        if (key === undefined) {
          continue;
        }
        const newest = from.find(item => Object.hasOwn(item, key));
        if (newest?.[key] !== undefined) {
          delete newest[key];
          dropped = true;
        }
      }
      return dropped;
    };
    // Validation fills in the defaults.
    while (!validate(settings) && dropWrong(saved)) {
      settings = joined(saved);
    }
    if (validate.errors) {
      // Not in the form, which would save them as if the user had chosen them.
      const { schema } = entry.source;
      const empty = without(emptySettings(schema), Object.keys(settings));
      if (!validate({ ...settings, ...empty })) {
        dropWrong([empty]);
      }
      Object.assign(settings, empty);
    }
    return { values: settings, saved };
  }

  save(entry: Entry, values: Settings, workspace: boolean) {
    const { id } = entry.manifest;
    const format = formatOf(entry);
    const data = copy(values);
    // Which fills in defaults.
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
    const given = copy(values);
    const saved = joined(this.saved(entry, workspace));
    const previous = this.settings(entry, workspace);
    // Never those that only have their default or a converted value.
    const changes = Object.fromEntries(
      Object.keys({ ...previous, ...given })
        .filter(key =>
          Object.hasOwn(given, key)
            ? stableText(previous[key]) !== stableText(data[key])
            : Object.hasOwn(saved, key)
        )
        .map(key => [key, given[key] as Json | undefined])
    );
    if (workspace) {
      // The Yjs observer publishes changes for local and remote writes.
      const { rootYDoc } = this.binding.writable();
      writeShared(rootYDoc, id, format, changes, secrets);
      return;
    }

    const formats = this.formats(entry, false);
    formats.set(format, { ...formats.get(format), ...changes });
    for (const [item, saved] of formats) {
      if (item <= format) {
        formats.set(item, without(saved, secrets));
      }
    }
    this.device(id).update(deviceRecord(formats));
    this.changed.emit({ id, workspace: false });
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

    const checkSetting = (key: string, scope: string) => {
      lifetime.assertActive();
      checkInstallation();
      if (scope !== 'workspace' && scope !== 'user')
        throw new PluginError('invalid', 'Expected a user or workspace scope');
      if (
        typeof key !== 'string' ||
        !source.schema?.properties ||
        !Object.hasOwn(source.schema.properties, key)
      )
        throw new PluginError('invalid', 'Undeclared setting');
      checkKey(key);
      return scope === 'workspace';
    };
    return {
      edit: (key: string, scope: 'workspace' | 'user' = 'user') => {
        const workspace = checkSetting(key, scope);
        const account = this.accountRevision;
        const revision = this.binding.workspaceRevision;
        const inspect = () => {
          const { values, saved } = this.resolve(entry, workspace);
          const value = Object.hasOwn(values, key) ? values[key] : undefined;
          const changed =
            saved.find(item => Object.hasOwn(item, key))?.[key] !== undefined;
          const origin =
            value === undefined ? 'unset' : changed ? scope : 'default';
          return {
            values,
            value,
            source: origin,
            stamp: stableText([origin, value]),
          } as const;
        };
        const { value, source: origin, stamp } = inspect();
        let used = false;
        const apply = (next?: Json) => {
          checkSetting(key, scope);
          if (
            used ||
            this.accountRevision !== account ||
            (workspace && this.binding.workspaceRevision !== revision)
          ) {
            throw new PluginError('stale', 'Reopen this preference');
          }
          // Compare only the selected key, preserving unrelated changes on this replica.
          const current = inspect();
          if (current.stamp !== stamp)
            throw new PluginError('stale', 'Preference changed');
          if (next === undefined) delete current.values[key];
          else current.values[key] = next;
          used = true;
          try {
            this.save(entry, current.values, workspace);
          } catch (error) {
            used = false;
            throw error;
          }
        };
        return {
          value,
          source: origin,
          set(next: Json) {
            const data = copy(next);
            if (data === undefined)
              throw new PluginError(
                'invalid',
                'Use reset to clear a preference'
              );
            apply(data);
          },
          reset: () => apply(),
        };
      },
      set: (key: string, value: Json, scope = 'user') => {
        const workspace = checkSetting(key, scope);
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
            if (event.id !== manifest.id || event.workspace !== workspace) {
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

  /** Private, device-local expansion preferences, cleared with this extension. */
  sidebarStorage(id: string, account: string) {
    const { get, set } = this.device(id, account);
    return {
      get: () => get('sidebar:expanded'),
      set: (value: Json) => set('sidebar:expanded', value),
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

  /** What was typed in the plugin's panels and is not saved. */
  draftStorage(id: string) {
    const key = this.key(id) + 'drafts';
    return {
      get: () => this.data.getItem(key),
      set: (drafts: string) => this.data.setItem(key, drafts),
    };
  }

  deviceStorage(
    id: string,
    lifetime: Lifetime,
    check: (capability: string) => void,
    watchGrants: Watch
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
    const canWrite = () => {
      try {
        check('storage');
        return true;
      } catch {
        return false;
      }
    };
    return {
      get canWrite() {
        return canWrite();
      },
      onDidChangeWritable: (fn: (writable: boolean) => void) => {
        check('storage');
        return writableChanges(
          lifetime,
          'event:storage.device.writable',
          canWrite,
          [watchGrants],
          fn
        );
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
