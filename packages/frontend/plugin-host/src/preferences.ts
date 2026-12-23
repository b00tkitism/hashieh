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
    const key = this.key(id) + 'device';
    if (this.dataStorage) {
      this.dataStorage.forget(key);
    } else {
      this.storage.removeItem(key);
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
      delete: (key: string) => {
        const values = read();
        delete values[key];
        write(values);
      },
      entries: read,
    };
  }

  settings(entry: Entry, workspace: boolean) {
    const id = entry.manifest.id;
    const stored = workspace
      ? this.binding
          .require()
          .rootYDoc.getMap<Settings>('plugin-settings')
          .get(id)
      : this.device(id).get('settings');
    const settings = isSettings(stored) ? copy(stored) : {};
    entry.validate?.(settings);
    return settings;
  }

  save(entry: Entry, values: Settings, workspace: boolean) {
    const id = entry.manifest.id;
    const data = copy(values);
    if (entry.validate && !entry.validate(data)) {
      throw new PluginError('invalid', JSON.stringify(entry.validate.errors));
    }
    if (workspace) {
      if (!this.mayShare(entry)) {
        throw new PluginError('missing_capability', 'Requires workspace.write');
      }
      // The Yjs observer publishes changes for local and remote writes.
      this.binding
        .writable()
        .rootYDoc.getMap<Settings>('plugin-settings')
        .set(id, data);
      return;
    }

    const previous = this.settings(entry, false);
    this.device(id).set('settings', data);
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
        return lifetime.add(
          this.changed.subscribe(event => {
            if (
              event.id === manifest.id &&
              event.key === key &&
              event.workspace === workspace
            ) {
              return notify(read(key, workspace));
            }
          }),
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
