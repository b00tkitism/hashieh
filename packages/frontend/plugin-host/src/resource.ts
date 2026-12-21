import { limits } from './limits';

type Cached = Blob | { bytes: ArrayBuffer; type: string } | 404 | 410;

// Capacitor custom origins do not consistently support CacheStorage.
function transact(url: string, body?: Cached) {
  return new Promise<unknown>((resolve, reject) => {
    const request = indexedDB.open('affine-plugins-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('files', body ? 'readwrite' : 'readonly');
        const files = tx.objectStore('files');
        const job = body ? files.put(body, url) : files.get(url);
        tx.oncomplete = () => resolve(job.result);
        tx.onabort = () => reject(tx.error ?? job.error);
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

export async function offline(url: string, limit: number) {
  const value = await transact(url);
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
      throw new Error('Plugin resource too large');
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
      await transact(url, blob);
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
  await transact(url, { bytes: await blob.arrayBuffer(), type: blob.type });
  storeBytes = true;
}

export async function digest(data: BufferSource) {
  const bytes = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(bytes), n =>
    n.toString(16).padStart(2, '0')
  ).join('');
}

async function readBody(response: Response, limit: number) {
  if (!response.body) {
    throw new Error('Missing plugin asset body');
  }
  // Count decoded bytes, including for compressed or chunked responses.
  let size = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > limit) {
          throw new Error('Plugin resource too large');
        }
        controller.enqueue(chunk);
      },
    })
  );
  return new Response(body, { headers: response.headers }).blob();
}

async function checked(blob: Blob, limit: number, hash?: string) {
  if (blob.size > limit) {
    throw new Error('Plugin resource too large');
  }
  if (hash && (await digest(await blob.arrayBuffer())) !== hash) {
    throw new Error('Plugin asset integrity mismatch');
  }
  return blob;
}

// Return the verified bytes themselves, or an HTTP error status. Do not
// clone the response stream or read it again when storing it for offline use.
export async function resource(
  url: string,
  cache: boolean,
  {
    hash,
    limit = limits.asset,
    signal,
  }: {
    hash?: string;
    limit?: number;
    signal?: AbortSignal;
  } = {}
) {
  signal?.throwIfAborted();
  const cacheKey = hash ? `${url}#sha256=${hash}` : url;
  // A verified, content-addressed asset does not need a fresh network
  // round trip. The catalog itself is still fetched on every online boot.
  if (cache && hash) {
    const saved = await offline(cacheKey, limit).catch(() => undefined);
    signal?.throwIfAborted();
    if (saved instanceof Blob) {
      const valid = await checked(saved, limit, hash).catch(() => undefined);
      signal?.throwIfAborted();
      if (valid) {
        return valid;
      }
    }
  }
  let response: Response;
  const timeout = AbortSignal.timeout(3500);
  try {
    // CDNs can cache static filenames across releases despite no-store.
    // Keep existing offline keys and verify the response independently.
    const target = hash ? `${url}?sha256=${hash}` : url;
    response = await fetch(target, {
      signal:
        signal && AbortSignal.any
          ? AbortSignal.any([signal, timeout])
          : timeout,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    });
  } catch (err) {
    // Disposing a plugin must never start a second read from offline storage.
    signal?.throwIfAborted();
    const cached = cache ? await offline(cacheKey, limit) : undefined;
    signal?.throwIfAborted();
    if (cached !== undefined) {
      return cached instanceof Blob ? checked(cached, limit, hash) : cached;
    }
    throw err;
  }
  signal?.throwIfAborted();
  if (response.ok) {
    const blob = await checked(await readBody(response, limit), limit, hash);
    signal?.throwIfAborted();
    if (cache) {
      await saveBlob(cacheKey, blob).catch(console.warn);
    }
    return blob;
  }
  void response.body?.cancel().catch(console.warn);
  if (cache && !hash && (response.status === 404 || response.status === 410)) {
    // A withdrawn resource must stay withdrawn on the next offline boot.
    // Transient server errors leave the last known response intact.
    await transact(cacheKey, response.status);
  }
  return response.status;
}
