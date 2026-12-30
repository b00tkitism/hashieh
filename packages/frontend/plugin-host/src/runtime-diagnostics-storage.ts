import { database } from './local-database';
import { locate } from './local-scope';

export type RuntimeStorageUsage = {
  status: 'ready' | 'partial' | 'denied' | 'unavailable';
  bytes: number | null;
};

const maxBytes = 4 * 1024 * 1024;
const maxRows = 256;
const utf8 = new TextEncoder();

// Measure leaf values and keys in UTF-8, plus binary payloads. Leave out
// database overhead, object delimiters and estimates for other extensions.
class Payload {
  private remaining = 20_000;
  private bytes = 0;
  partial = false;

  append(value: unknown, depth = 0) {
    if (this.partial || depth > 64 || --this.remaining < 0) {
      this.partial = true;
      return;
    }
    const descend = (child: unknown) => this.append(child, depth + 1);
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      this.bytes += value.byteLength;
    } else if (value instanceof Map) {
      for (const [key, item] of value) {
        descend(key);
        descend(item);
        if (this.partial) break;
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        descend(item);
        if (this.partial) break;
      }
    } else if (value && typeof value === 'object') {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        descend(key);
        descend((value as Record<string, unknown>)[key]);
        if (this.partial) break;
      }
    } else if (value !== undefined) {
      const text = String(value);
      this.bytes +=
        text.length > maxBytes - this.bytes
          ? text.length
          : utf8.encode(text).byteLength;
    }
    if (this.bytes > maxBytes) {
      this.bytes = maxBytes;
      this.partial = true;
    }
  }

  result(): RuntimeStorageUsage {
    return { status: this.partial ? 'partial' : 'ready', bytes: this.bytes };
  }
}

export const missingUsage = (denied = false): RuntimeStorageUsage => ({
  status: denied ? 'denied' : 'unavailable',
  bytes: null,
});

export function deviceUsage(entries: () => unknown) {
  try {
    const total = new Payload();
    total.append(entries());
    return total.result();
  } catch {
    return missingUsage();
  }
}

/** No collection handles, migrations or writes. Abort a version-change
 * transaction for an absent database rather than creating storage to count it.
 * A moved/deleted scope is never followed into another account. */
export async function collectionUsage(
  id: string,
  account: string,
  workspace: string,
  signal: AbortSignal
): Promise<RuntimeStorageUsage> {
  const owns = () => {
    const location = locate(account, workspace);
    return location.account === account && location.workspace === workspace;
  };
  if (!owns() || typeof indexedDB.databases !== 'function')
    return missingUsage();
  const name = database(account, id);
  const known = await indexedDB.databases();
  signal.throwIfAborted();
  if (!owns()) return missingUsage();
  // Opening even an empty database can leave a version-zero entry on
  // some clients. Check existence first and guard a concurrent deletion
  // below. Older clients without a listing report unavailable.
  if (!known.some(db => db.name === name && db.version !== 0))
    return new Payload().result();
  const result = await new Promise<RuntimeStorageUsage>((resolve, reject) => {
    signal.throwIfAborted();
    const total = new Payload();
    let done = false;
    let missing = false;
    let tx: IDBTransaction | undefined;
    const finish = (usage: RuntimeStorageUsage) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', cancel);
      resolve(usage);
    };
    const cancel = () => {
      done = true;
      reject(signal.reason);
      try {
        tx?.abort();
      } catch {
        // The transaction has already ended.
      }
    };
    const request = indexedDB.open(name);
    signal.addEventListener('abort', cancel, { once: true });
    request.onblocked = () => finish(missingUsage());
    request.onupgradeneeded = event => {
      missing = event.oldVersion === 0;
      request.transaction?.abort();
    };
    request.onerror = () => finish(missing ? total.result() : missingUsage());
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (done) return;
        tx = db.transaction('local', 'readonly');
        const store = tx.objectStore('local');
        const moved = store.get(['', workspace]);
        tx.onabort = () => finish(missingUsage());
        tx.oncomplete = () =>
          finish(moved.result ? missingUsage() : total.result());
        const range = IDBKeyRange.bound(
          [workspace],
          [workspace, []],
          false,
          true
        );
        let rows = 0;
        const cursor = store.openCursor(range);
        cursor.onsuccess = () => {
          const item = cursor.result;
          if (!item || done || moved.result) return;
          if (++rows > maxRows) {
            total.partial = true;
            return;
          }
          total.append(item.key);
          total.append(item.value);
          if (!total.partial) item.continue();
        };
      } catch {
        finish(missingUsage());
      } finally {
        db.close();
      }
    };
  });
  signal.throwIfAborted();
  return owns() ? result : missingUsage();
}
