import { I18n } from '@affine/i18n';

import { TranslatedError } from './errors';
import { limits } from './limits';

// Times are in milliseconds. A file may take `minimum` plus the time its size
// needs at `bytesPerSecond`, as long as data keeps arriving.
export const downloadLimits = {
  response: 3_500,
  stall: 5_000,
  minimum: 60_000,
  bytesPerSecond: 16 * 1024,
} as const;

type Cached = Blob | { bytes: ArrayBuffer; type: string } | 404 | 410;

/** The bytes are wrong. A saved copy must never hide this. */
class FileRejected extends Error {}

/** The server or connection failed, so the file could not be checked. */
export class DownloadFailed extends TranslatedError {
  constructor(
    message: string | (() => string),
    /** No connection was made at all, as on a device that is offline. */
    readonly unreachable = false,
    options?: ErrorOptions
  ) {
    super(typeof message === 'string' ? () => message : message, options);
  }
}

function tooLarge() {
  return new FileRejected('Plugin resource too large');
}

// Capacitor custom origins do not consistently support CacheStorage.
export function transact<T>(
  mode: IDBTransactionMode,
  run: (files: IDBObjectStore) => IDBRequest<T> | undefined
) {
  return new Promise<T | undefined>((resolve, reject) => {
    const request = indexedDB.open('affine-plugins-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('files', mode);
        const job = run(tx.objectStore('files'));
        tx.oncomplete = () => resolve(job?.result);
        tx.onabort = () => reject(tx.error ?? job?.error);
      } catch (error) {
        // Opening a transaction or cloning a value can throw synchronously.
        reject(error);
      } finally {
        // close() lets an already started transaction finish.
        db.close();
      }
    };
  });
}

function put(url: string, body: Cached) {
  return transact('readwrite', files => files.put(body, url));
}

export function fileKey(url: string, hash: string) {
  return `${url}#sha256=${hash}`;
}

/** Every saved record whose URL starts with `base`. */
export async function savedKeys(base: string) {
  const keys = await transact('readonly', files => files.getAllKeys());
  return (keys ?? []).filter(
    (key): key is string => typeof key === 'string' && key.startsWith(base)
  );
}

/**
 * Delete the records under `base` that `keep` does not name. Keys are listed
 * before `keep` runs, so files saved by another window meanwhile survive.
 */
export async function prune(
  base: string,
  keep: (keys: string[]) => Promise<Set<string>>
) {
  const keys = await savedKeys(base);
  const kept = await keep(keys);
  const unused = keys.filter(key => !kept.has(key));
  if (unused.length) {
    await transact('readwrite', files => {
      for (const key of unused) {
        files.delete(key);
      }
      return undefined;
    });
  }
}

/** Read a saved file or HTTP status. Pass `record` if it was already read. */
export async function offline(url: string, limit: number, record?: unknown) {
  const saved =
    record ?? (await transact<unknown>('readonly', files => files.get(url)));
  const value =
    saved && typeof saved === 'object' && 'status' in saved
      ? saved.status
      : saved;
  if (value === 404 || value === 410 || value instanceof Blob) {
    return value;
  }
  if (
    value &&
    typeof value === 'object' &&
    'bytes' in value &&
    value.bytes instanceof ArrayBuffer &&
    'type' in value &&
    typeof value.type === 'string'
  ) {
    if (value.bytes.byteLength > limit) {
      throw tooLarge();
    }
    return new Blob([value.bytes], { type: value.type });
  }
  return;
}

// Some WebKit stores accept ArrayBuffers but reject Blobs. Keep the low-copy
// path on other engines and continue reading both formats across upgrades.
let storeBytes = false;
export async function saveBlob(url: string, blob: Blob) {
  if (!storeBytes) {
    try {
      await put(url, blob);
      return;
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        (error.name !== 'DataCloneError' && error.name !== 'UnknownError')
      ) {
        throw error;
      }
    }
  }
  await put(url, { bytes: await blob.arrayBuffer(), type: blob.type });
  storeBytes = true;
}

export async function digest(data: BufferSource) {
  const bytes = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(bytes), n =>
    n.toString(16).padStart(2, '0')
  ).join('');
}

/** Save a file and read it back. False means it will be missing offline. */
export async function store(key: string, blob: Blob, hash?: string) {
  try {
    await saveBlob(key, blob);
    const saved = await offline(key, blob.size);
    if (!(saved instanceof Blob) || saved.size !== blob.size) {
      throw new Error('Plugin file was not saved');
    }
    await checked(saved, blob.size, hash);
    return true;
  } catch (error) {
    console.warn(error);
    return false;
  }
}

export async function checked(blob: Blob, limit: number, hash?: string) {
  if (blob.size > limit) {
    throw tooLarge();
  }
  if (hash && (await digest(await blob.arrayBuffer())) !== hash) {
    throw new FileRejected('Plugin asset integrity mismatch');
  }
  return blob;
}

type Transfer = {
  limit: number;
  signal?: AbortSignal;
  /**
   * `index` bounds the whole request, because startup waits for it. `asset`
   * bounds the wait for headers and for each chunk, so a slow connection can
   * finish a large file while a dead one still fails quickly.
   */
  deadline?: 'index' | 'asset';
  /** The server answered. The body may take longer. */
  onResponse?: () => void;
  /** Decoded bytes of this file received so far. */
  onProgress?: (received: number) => void;
};

// Returns the body, or the status of an unsuccessful response.
async function download(
  url: string,
  { limit, signal, deadline, onResponse, onProgress }: Transfer
) {
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  const expire = () =>
    controller.abort(
      new DOMException('Plugin download timed out', 'TimeoutError')
    );
  let idle = setTimeout(expire, downloadLimits.response);
  let total: ReturnType<typeof setTimeout> | undefined;
  let size = 0;
  let reached = false;
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    });
    reached = true;
    onResponse?.();
    // An adapter may resolve after cancellation. Never read its body.
    controller.signal.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(console.warn);
      return response.status;
    }
    if (!response.body) {
      throw new Error('Missing plugin asset body');
    }
    const waitForChunk = () => {
      if (deadline !== 'index') {
        clearTimeout(idle);
        idle = setTimeout(expire, downloadLimits.stall);
      }
    };
    waitForChunk();
    if (deadline !== 'index') {
      const declared = Number(response.headers.get('content-length')) || limit;
      const seconds = Math.min(declared, limit) / downloadLimits.bytesPerSecond;
      total = setTimeout(expire, downloadLimits.minimum + seconds * 1000);
    }
    // Count decoded bytes, including for compressed or chunked responses.
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, stream) {
          size += chunk.byteLength;
          if (size > limit) {
            throw tooLarge();
          }
          waitForChunk();
          onProgress?.(size);
          stream.enqueue(chunk);
        },
      }),
      { signal: controller.signal }
    );
    return await new Response(body, { headers: response.headers }).blob();
  } catch (error) {
    signal?.throwIfAborted();
    // Engines can replace a stream's own error with a network error.
    if (size > limit) {
      throw tooLarge();
    }
    const expired = controller.signal.aborted;
    const cause = expired ? controller.signal.reason : error;
    const isUnreachable = !reached && !expired;
    // A browser says no more than "Failed to fetch", whatever the reason was.
    const message = isUnreachable
      ? () =>
          I18n['com.affine.plugins.unreachable']({
            server: new URL(url).origin,
          })
      : cause instanceof Error
        ? cause.message
        : String(cause);
    throw new DownloadFailed(message, isUnreachable, { cause });
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
    signal?.removeEventListener('abort', cancel);
  }
}

function isTransient(status: number) {
  return status >= 500 || status === 408 || status === 429;
}

export type Resource = {
  /** The verified bytes themselves, or an HTTP error status. */
  value: Blob | number;
  /** Why the last good copy was used, when the server could not be. */
  stale?: Error;
  /** The value was read back from this device's storage. */
  saved: boolean;
};

/**
 * Read a catalog or plugin file. A connection error, a server error (5xx, 408
 * or 429) and a response that `validate` rejects all leave the last good copy
 * in use. 404 and 410 withdraw it. Wrong bytes for `hash`, an oversized body
 * and cancellation always throw. If the saved copy is unusable too, the failed
 * download is what gets reported, because a later one repairs both.
 */
export async function resource(
  url: string,
  {
    cache = true,
    save = cache,
    hash,
    limit = limits.asset,
    validate,
    signal,
    from = url,
    ...transfer
  }: Partial<Transfer> & {
    /** Download from here. The file is still saved under `url`. */
    from?: string;
    cache?: boolean;
    /** False leaves it to the caller to save a file or its withdrawal. */
    save?: boolean;
    hash?: string;
    /** Throw to refuse a response before it replaces the last good copy. */
    validate?: (blob: Blob) => Promise<void>;
  } = {}
): Promise<Resource> {
  signal?.throwIfAborted();
  const cacheKey = hash ? fileKey(url, hash) : url;
  // A verified, content-addressed asset does not need a fresh network
  // round trip. The catalog itself is still fetched on every online boot.
  if (cache && hash) {
    const saved = await offline(cacheKey, limit).catch(() => undefined);
    signal?.throwIfAborted();
    if (saved instanceof Blob) {
      const valid = await checked(saved, limit, hash).catch(() => undefined);
      signal?.throwIfAborted();
      if (valid) {
        return { value: valid, saved: true };
      }
    }
  }
  let status: number | undefined;
  let failure: Error;
  try {
    // CDNs can cache static filenames across releases despite no-store.
    // Keep existing offline keys and verify the response independently.
    const target = hash ? `${from}?sha256=${hash}` : from;
    const result = await download(target, { limit, signal, ...transfer });
    if (result instanceof Blob) {
      const value = await checked(result, limit, hash);
      await validate?.(value);
      signal?.throwIfAborted();
      const saved = save && (await store(cacheKey, value, hash));
      signal?.throwIfAborted();
      return { value, saved };
    }
    status = result;
    failure = new DownloadFailed(`HTTP ${status}`);
  } catch (error) {
    // Disposing a plugin must never start a second read from offline storage.
    signal?.throwIfAborted();
    if (error instanceof FileRejected) {
      throw error;
    }
    failure = error instanceof Error ? error : new Error(String(error));
  }
  if (status !== undefined && !isTransient(status)) {
    if (save && !hash && (status === 404 || status === 410)) {
      // A withdrawn resource must stay withdrawn on the next offline boot.
      await put(cacheKey, status);
    }
    return { value: status, saved: false };
  }
  const last = cache
    ? await lastGood(cacheKey, limit, hash, validate).catch(error => {
        if (failure instanceof DownloadFailed) {
          const { message, unreachable } = failure;
          throw new DownloadFailed(
            `${message}; saved copy unusable: ${error.message}`,
            unreachable,
            { cause: failure }
          );
        }
        throw failure;
      })
    : undefined;
  signal?.throwIfAborted();
  if (last !== undefined) {
    return { value: last, stale: failure, saved: true };
  }
  if (status !== undefined) {
    return { value: status, saved: false };
  }
  throw failure;
}

async function lastGood(
  key: string,
  limit: number,
  hash: string | undefined,
  validate: ((blob: Blob) => Promise<void>) | undefined
) {
  let saved: Awaited<ReturnType<typeof offline>>;
  try {
    saved = await offline(key, limit);
  } catch (error) {
    if (error instanceof FileRejected) {
      throw error;
    }
    // Without storage, report why the download itself failed.
    return;
  }
  if (!(saved instanceof Blob)) {
    return saved;
  }
  await checked(saved, limit, hash);
  // Earlier hosts could save an invalid catalog.
  return validate
    ? validate(saved).then(
        () => saved,
        () => undefined
      )
    : saved;
}
