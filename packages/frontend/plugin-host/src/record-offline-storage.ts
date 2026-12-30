import type { RecordData } from '@affine/realtime/records';
import { z } from 'zod';

import { PluginError } from './errors';
import { read, transact } from './local-database';
import type { Options } from './plugin';

type Storage = Options['storage'];
type Sealed = {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
};

// Separate from extension collections, pending drafts, backups and exports.
// The account-bound host store holds only a random authorization marker.
// IndexedDB holds the nonextractable key and encrypted bytes. Neither store
// alone is sufficient to open a page.
const database = 'affine-host:record-pages:v1';
const prefix = 'host:record-page:';
const maxBytes = 544 * 1024;
const maximum = 4;
const marker = z
  .object({
    token: z.string().uuid(),
    nonce: z.string().uuid(),
    release: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    login: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    from: z.number().int().safe().nonnegative(),
    until: z.number().int().safe().positive(),
    count: z.number().int().min(0).max(50),
  })
  .strict()
  .refine(page => page.until > page.from && page.until - page.from <= 900_000);
type Marker = z.infer<typeof marker>;

const unavailable = () =>
  new PluginError('unavailable', 'Protected record storage unavailable');
const stale = () =>
  new PluginError('stale', 'Reconnect to load a fresh record page');
const text = new TextEncoder();
const associated = (binding: string, value: string) =>
  text.encode(JSON.stringify([database, binding, value]));

export async function seal(
  items: RecordData[],
  additionalData?: Uint8Array<ArrayBuffer>
) {
  const bytes = text.encode(JSON.stringify(items));
  try {
    if (bytes.length > maxBytes)
      throw new PluginError('limit', 'Choose a smaller page');
    const key = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, ...(additionalData ? { additionalData } : {}) },
      key,
      bytes
    );
    return { key, iv, ciphertext };
  } finally {
    bytes.fill(0);
  }
}

export async function unseal(
  { key, iv, ciphertext }: Sealed,
  check: () => void,
  additionalData?: Uint8Array<ArrayBuffer>
): Promise<RecordData[]> {
  if (
    !key ||
    key.extractable !== false ||
    key.algorithm?.name !== 'AES-GCM' ||
    iv?.byteLength !== 12 ||
    !ciphertext ||
    ciphertext.byteLength > maxBytes + 16
  )
    throw unavailable();
  const bytes = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, ...(additionalData ? { additionalData } : {}) },
      key,
      ciphertext
    )
  );
  try {
    check();
    return JSON.parse(new TextDecoder().decode(bytes)) as RecordData[];
  } finally {
    bytes.fill(0);
  }
}

async function transaction<T>(work: (store: IDBObjectStore) => Promise<T>) {
  try {
    const result = await transact(database, 'readwrite', work, {
      strict: true,
    });
    if (result) return result.value;
  } catch (error) {
    if (error instanceof PluginError) throw error;
  }
  throw unavailable();
}

export async function protectedPages(storage: Storage) {
  try {
    if (
      !globalThis.isSecureContext ||
      !globalThis.indexedDB ||
      !globalThis.crypto?.subtle ||
      !storage.keys
    )
      return false;
    storage.keys();
    // Some webviews support Web Crypto but cannot clone a nonextractable
    // CryptoKey to persistent storage. Never export a key as a fallback.
    const token = crypto.randomUUID();
    const item = await seal([]);
    const cloned: Sealed = await transaction(async store => {
      await read(store.add(item, token));
      const copy = await read(store.get(token));
      await read(store.delete(token));
      return copy;
    });
    const data = await unseal(cloned, () => {});
    return data.length === 0;
  } catch {
    return false;
  }
}

function inspect(value: string) {
  try {
    return marker.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

const purge = (token: string) =>
  transaction(store => read(store.delete(token)));

function remove(storage: Storage, key: string, value: string) {
  if (storage.getItem(key) === value) storage.removeItem(key);
  const old = inspect(value);
  // A concurrent replacement has its own token. Delayed cleanup of the
  // displaced page may only erase the displaced key and ciphertext.
  if (old) return purge(old.token);
  return Promise.resolve();
}

function clear(storage: Storage, key: string, value: string) {
  try {
    remove(storage, key, value).catch(() => {});
  } catch {
    // When the marker store fails, still destroy the other half.
    const old = inspect(value);
    if (old) purge(old.token).catch(() => {});
  }
}

function visitPages(
  storage: Storage,
  visit: (key: string, value: string) => void
) {
  try {
    for (const key of storage.keys?.() ?? []) {
      if (!key.startsWith(prefix)) continue;
      try {
        const value = storage.getItem(key);
        if (value) visit(key, value);
      } catch {
        // Continue clearing any other markers the host can read.
      }
    }
  } catch {
    // A profile may have lost storage permission. Sign-out must continue.
  }
}

export function forgetRecordPages(storage: Storage, id?: string) {
  const scope = id ? prefix + id + ':' : prefix;
  visitPages(storage, (key, value) => {
    if (key.startsWith(scope)) clear(storage, key, value);
  });
}

// Register at account startup, even when no extension restores a page.
// A reconnect ends all previous local authorizations. A fresh online
// acquisition must obtain a new workspace decision and device approval.
export function followRecordPages(
  storage: Storage,
  active: (id: string, release: string) => boolean
) {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const reset = () => forgetRecordPages(storage);
  if (globalThis.navigator?.onLine !== false) reset();
  else {
    visitPages(storage, (key, value) => {
      const saved = inspect(value);
      const now = Date.now();
      const id = key.slice(prefix.length).split(':')[0];
      if (
        !saved ||
        now < saved.from ||
        now >= saved.until ||
        !active(id, saved.release)
      )
        clear(storage, key, value);
      else {
        timers.push(
          setTimeout(() => clear(storage, key, value), saved.until - now)
        );
      }
    });
  }
  globalThis.addEventListener?.('online', reset);
  return () => {
    globalThis.removeEventListener?.('online', reset);
    for (const timer of timers) clearTimeout(timer);
  };
}

export async function pageSlot(
  storage: Storage,
  id: string,
  binding: string,
  release: string,
  login: string | null = null
) {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', text.encode(binding))
  );
  const key =
    prefix +
    id +
    ':' +
    Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');

  function lease(saved: Marker, value: string, check: () => void) {
    const { token, from, until, count } = saved;
    const data = associated(binding, value);
    let last = Date.now();
    const verify = () => {
      check();
      const now = Date.now();
      if (
        now < last ||
        now < from ||
        now >= until ||
        storage.getItem(key) !== value
      )
        throw stale();
      last = now;
    };
    return {
      count,
      expiresAt: until,
      check: verify,
      forget: () => clear(storage, key, value),
      async read() {
        verify();
        try {
          const item: Sealed = await transaction(async store => {
            const row = await read(store.get(token));
            if (!row || row.until !== until || Date.now() < row.observed)
              throw stale();
            // The high-water mark detects a rollback across an offline restart.
            row.observed = Date.now();
            await read(store.put(row, token));
            return row;
          });
          const items = await unseal(item, verify, data);
          if (!Array.isArray(items) || items.length !== count)
            throw unavailable();
          return items;
        } catch (error) {
          clear(storage, key, value);
          if (error instanceof PluginError) throw error;
          throw unavailable();
        }
      },
    };
  }

  return {
    async save(
      items: RecordData[],
      from: number,
      until: number,
      check: () => void
    ) {
      const prior = storage.getItem(key);
      const saved = marker.parse({
        token: crypto.randomUUID(),
        nonce: crypto.randomUUID(),
        from,
        until,
        release,
        login,
        count: items.length,
      });
      const value = JSON.stringify(saved);
      const sealed = await seal(items, associated(binding, value));
      check();
      const old = prior && inspect(prior);
      await transaction(async store => {
        for (const row of await read(store.getAll(undefined, maximum))) {
          if (row.until <= Date.now() || row.observed > Date.now())
            await read(store.delete(row.token));
        }
        if (old) await read(store.delete(old.token));
        if ((await read(store.count())) >= maximum)
          throw new PluginError('limit', 'Forget a saved record page first');
        check();
        await read(
          store.add(
            {
              ...sealed,
              token: saved.token,
              until,
              observed: Date.now(),
            },
            saved.token
          )
        );
      });
      try {
        check();
        if (storage.getItem(key) !== prior) throw stale();
        storage.setItem(key, value);
        const result = lease(saved, value, check);
        result.check();
        return result;
      } catch (error) {
        clear(storage, key, value);
        if (error instanceof PluginError) throw error;
        throw unavailable();
      }
    },
    restore(check: () => void) {
      const value = storage.getItem(key);
      if (!value) throw new PluginError('not_found', 'No saved record page');
      const saved = inspect(value);
      try {
        if (!saved || saved.release !== release || saved.login !== login)
          throw stale();
        const result = lease(saved, value, check);
        result.check();
        return result;
      } catch (error) {
        clear(storage, key, value);
        throw error;
      }
    },
    async forget() {
      const value = storage.getItem(key);
      if (value) await remove(storage, key, value);
    },
  };
}
