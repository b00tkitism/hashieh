import type { SecretRequest, SecretResponse } from '../types/preload';
import { PluginError, storageError } from './errors';
import { type Disposable, invoke, type Lifetime, Signal } from './lifetime';
import { enqueue, open, read } from './local';

export type SecretOwner = { plugin: string; account: string };

/** Where values are kept. Errors must never contain one. */
export type SecretStore = {
  get(owner: SecretOwner, key: string): Promise<string | undefined>;
  set(owner: SecretOwner, key: string, value: string): Promise<void>;
  delete(owner: SecretOwner, key: string): Promise<void>;
  keys(owner: SecretOwner): Promise<string[]>;
  /**
   * Delete a value and tell whether it was there. In browser storage only one
   * of several tabs gets true. Native clients rely on Web Locks instead.
   */
  take(owner: SecretOwner, key: string): Promise<boolean>;
  /** Without an account, delete the values of every account. */
  clear(plugin: string, account?: string): Promise<void>;
};

/** One account's values, whichever account is active when a call is made. */
export type AccountSecrets = {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
};

const maxKey = 512;
const maxValue = 64 * 1024;
const channelName = 'affine-plugin-secrets';
const database = 'affine-plugin-secrets';

// The host keeps the state of unfinished sign-ins beside the plugin's values.
const own = 'data:';

const everything = (prefix: string[]) =>
  IDBKeyRange.bound(prefix, [...prefix, []], true, true);

async function transact<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
  also?: (store: IDBObjectStore) => unknown
) {
  if (typeof indexedDB === 'undefined') {
    throw new PluginError('unavailable', 'Browser storage is unavailable');
  }
  const db = await open(database);
  try {
    const tx = db.transaction('local', mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ?? new PluginError('unavailable', 'Browser storage failed')
        );
    });
    const values = tx.objectStore('local');
    const request = run(values);
    also?.(values);
    const [value] = await Promise.all([read(request), done]);
    return value;
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}

/** Browser storage is not encrypted, but separate from settings and exports. */
export const browserSecrets = {
  get: ({ plugin, account }, key) =>
    transact<string | undefined>('readonly', store =>
      store.get([plugin, account, key])
    ),
  async set({ plugin, account }, key, value) {
    await transact('readwrite', store =>
      store.put(value, [plugin, account, key])
    );
  },
  async delete({ plugin, account }, key) {
    await transact('readwrite', store => store.delete([plugin, account, key]));
  },
  async keys({ plugin, account }) {
    const keys = await transact('readonly', store =>
      store.getAllKeys(everything([plugin, account]))
    );
    return keys.map(key => (key as string[])[2]);
  },
  async take({ plugin, account }, key) {
    const name = [plugin, account, key];
    const found = await transact(
      'readwrite',
      store => store.count(name),
      store => store.delete(name)
    );
    return found > 0;
  },
  async clear(plugin, account) {
    if (typeof indexedDB !== 'undefined') {
      await transact('readwrite', store =>
        store.delete(
          everything(account === undefined ? [plugin] : [plugin, account])
        )
      );
    }
  },
} satisfies SecretStore;

/** The key store of the operating system, reached through the native app. */
export function nativeSecrets(
  send: (request: SecretRequest) => Promise<SecretResponse>
): SecretStore {
  const ask = async (request: SecretRequest) => {
    const response = await send(request).catch(() => undefined);
    if (response?.ok) {
      return response;
    }
    throw response?.code === 'quota'
      ? new PluginError('quota', 'This device has no space left')
      : new PluginError('unavailable', 'The system key store is unavailable');
  };
  const get = async (owner: SecretOwner, key: string) =>
    (await ask({ type: 'get', ...owner, key })).value;
  return {
    get,
    async set(owner, key, value) {
      await ask({ type: 'set', ...owner, key, value });
    },
    async delete(owner, key) {
      await ask({ type: 'delete', ...owner, key });
    },
    keys: async owner => (await ask({ type: 'keys', ...owner })).keys ?? [],
    async take(owner, key) {
      const found = (await get(owner, key)) !== undefined;
      await ask({ type: 'delete', ...owner, key });
      return found;
    },
    async clear(plugin, account) {
      await ask({ type: 'clear', plugin, account });
    },
  };
}

/**
 * Prefers the system's key store. A Linux desktop can lose its keyring between
 * two starts and get it back. Meanwhile values stay in the browser store, and
 * move over as soon as they can be encrypted.
 */
function combinedStore(store: SecretStore, encrypted: boolean): SecretStore {
  if (!encrypted) {
    return {
      ...browserSecrets,
      async set(owner, key, value) {
        await browserSecrets.set(owner, key, value);
        // An older value must not come back with the keyring.
        await store.delete(owner, key);
      },
      async delete(owner, key) {
        await browserSecrets.delete(owner, key);
        await store.delete(owner, key);
      },
      async clear(plugin, account) {
        await browserSecrets.clear(plugin, account);
        await store.clear(plugin, account);
      },
    };
  }
  let moved: Promise<void> | undefined;
  const move = async () => {
    if (typeof indexedDB === 'undefined') {
      return;
    }
    const keys = await transact('readonly', values => values.getAllKeys());
    for (const [plugin, account, key] of keys as string[][]) {
      const owner = { plugin, account };
      const value = await browserSecrets.get(owner, key);
      if (value !== undefined) {
        await store.set(owner, key, value);
        await browserSecrets.delete(owner, key);
      }
    }
  };
  // One tab at a time, or a late copy could replace a newer value.
  const ready = () =>
    (moved ??= Promise.resolve(
      navigator.locks ? navigator.locks.request(database, move) : move()
    ).catch(error => {
      moved = undefined;
      throw error;
    }));
  return {
    get: (...args) => ready().then(() => store.get(...args)),
    set: (...args) => ready().then(() => store.set(...args)),
    delete: (...args) => ready().then(() => store.delete(...args)),
    keys: (...args) => ready().then(() => store.keys(...args)),
    take: (...args) => ready().then(() => store.take(...args)),
    async clear(plugin, account) {
      await browserSecrets.clear(plugin, account);
      await store.clear(plugin, account);
    },
  };
}

/**
 * How a pinned write passes the time in which one of the plugin's AI tools
 * runs: it is accepted, and takes effect when the tool is over. The tool itself
 * may not write, but the host cannot tell its calls from those of a refresh,
 * whose token the provider may already have replaced.
 */
type PinnedWrites = { check(): void; ready(): Promise<unknown> };

type Change = SecretOwner & { key: string };

export class PluginSecrets {
  store: SecretStore = browserSecrets;
  protection: 'os' | 'browser' = 'browser';
  private readonly page = Math.random();
  private readonly changed = new Signal<Change>();
  /** Emits the previous account. Only native clients switch in place. */
  readonly accountChanged = new Signal<string>();

  constructor(private readonly account: () => string) {}

  /**
   * Use the native app's store. Call this before plugins start. Pass false if
   * the system has no key store now, for example no Linux keyring.
   */
  connect(store: SecretStore, encrypted: boolean) {
    this.store = combinedStore(store, encrypted);
    this.protection = encrypted ? 'os' : 'browser';
  }

  /** Native clients can switch to another account's values without a restart. */
  switched(previous: string) {
    this.accountChanged.emit(previous);
  }

  /** Delete a removed plugin's values, including unfinished sign-ins. */
  clear(plugin: string, account?: string) {
    return this.store.clear(plugin, account);
  }

  private announce(change: Change) {
    this.changed.emit(change);
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(channelName);
      channel.postMessage({ ...change, page: this.page });
      channel.close();
    }
  }

  context(
    plugin: string,
    lifetime: Lifetime,
    check: () => void,
    checkInstallation: () => void,
    pinned: PinnedWrites
  ) {
    const active = () => ({ plugin, account: this.account() });
    const stored = (key: string) => {
      if (typeof key !== 'string' || !key || key.length > maxKey) {
        throw new PluginError('invalid', 'Invalid secret key');
      }
      return own + key;
    };
    const names = async (from: SecretOwner) =>
      (await this.store.keys(from)).flatMap(key =>
        key.startsWith(own) ? [key.slice(own.length)] : []
      );
    // Calls take effect in order, whatever the platform does with them.
    const next = <T>(run: () => Promise<T>) =>
      enqueue(JSON.stringify([database, plugin]), run);
    const write = (
      from: SecretOwner,
      key: string,
      ready: Promise<unknown> | undefined,
      run: (name: string) => Promise<void>
    ) => {
      const name = stored(key);
      return next(async () => {
        await ready;
        await run(name);
        try {
          checkInstallation();
        } catch (error) {
          // Another window removed the plugin and its values meanwhile.
          await this.store.delete(from, name);
          throw error;
        }
        this.announce({ ...from, key });
      });
    };
    const values = (
      owner: () => SecretOwner,
      writes?: PinnedWrites
    ): AccountSecrets => ({
      get: async key => {
        check();
        const from = owner();
        const name = stored(key);
        const value = await next(() => this.store.get(from, name));
        check();
        return value;
      },
      set: async (key, value) => {
        (writes?.check ?? check)();
        if (typeof value !== 'string') {
          throw new PluginError('invalid', 'A secret must be a string');
        }
        if (value.length > maxValue) {
          throw new PluginError(
            'limit',
            `A secret can have at most ${maxValue} characters`
          );
        }
        const from = owner();
        await write(from, key, writes?.ready(), name =>
          this.store.set(from, name, value)
        );
      },
      delete: async key => {
        (writes?.check ?? check)();
        const from = owner();
        await write(from, key, writes?.ready(), name =>
          this.store.delete(from, name)
        );
      },
      keys: async () => {
        check();
        const from = owner();
        const keys = await next(() => names(from));
        check();
        return keys;
      },
    });
    return {
      protection: this.protection,
      ...values(active),
      // Its calls check the capability. A sign-in pins without having it.
      pin: () => {
        const owner = active();
        return values(() => owner, pinned);
      },
      onDidChange: (fn: (keys: string[]) => void): Disposable => {
        check();
        const receive = (change: Change) => {
          if (change.plugin === plugin && change.account === this.account()) {
            return fn([change.key]);
          }
        };
        const switched = async (previous: string) => {
          const current = active();
          const keys = new Set([
            ...(await names({ plugin, account: previous })),
            ...(await names(current)),
          ]);
          if (
            keys.size &&
            !lifetime.disposed &&
            current.account === this.account()
          ) {
            return fn([...keys]);
          }
        };
        const offs = [
          this.changed.subscribe(receive),
          this.accountChanged.subscribe(previous => {
            invoke(() => switched(previous), 'Plugin event failed');
          }),
        ];
        if (typeof BroadcastChannel !== 'undefined') {
          const channel = new BroadcastChannel(channelName);
          channel.onmessage = ({ data }) => {
            // This page's own writes arrive through the signal above.
            if (data.page !== this.page) {
              invoke(() => receive(data), 'Plugin event failed');
            }
          };
          offs.push(() => channel.close());
        }
        return lifetime.add(() => offs.forEach(off => off()));
      },
    };
  }
}
