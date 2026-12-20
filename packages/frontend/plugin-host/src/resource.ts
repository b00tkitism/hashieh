import { limits } from './limits';

type Cached = Blob | 404 | 410;

// Capacitor custom origins do not consistently support CacheStorage.
function offline(url: string, body?: Cached) {
  return new Promise<Cached | undefined>((resolve, reject) => {
    const request = indexedDB.open('affine-plugins-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('files', body ? 'readwrite' : 'readonly');
      const files = tx.objectStore('files');
      const job = body ? files.put(body, url) : files.get(url);
      tx.oncomplete = () => {
        db.close();
        const value = job.result;
        resolve(
          value === 404 || value === 410 || value instanceof Blob
            ? value
            : undefined
        );
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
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
    const saved = await offline(cacheKey).catch(() => undefined);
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
    response = await fetch(url, {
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
    const cached = cache ? await offline(cacheKey) : undefined;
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
      await offline(cacheKey, blob).catch(console.warn);
    }
    return blob;
  }
  void response.body?.cancel().catch(console.warn);
  if (cache && !hash && (response.status === 404 || response.status === 410)) {
    // A withdrawn resource must stay withdrawn on the next offline boot.
    // Transient server errors leave the last known response intact.
    await offline(cacheKey, response.status);
  }
  return response.status;
}
