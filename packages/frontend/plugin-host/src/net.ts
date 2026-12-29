import type { NetRequest, NetResponse } from '../types/preload';
import { failedAccess } from './access-audit';
import { PluginError } from './errors';
import { abortable, type Lifetime } from './lifetime';
import type { Platform } from './manifest';
import { readSource } from './platform-call';

export type SendRequest = (request: NetRequest) => Promise<NetResponse>;

export type NetworkTrace = {
  visit: (url: URL) => void;
  finish: (result: 'finished' | 'failed' | 'refused' | 'cancelled') => void;
};

export type NetworkOptions = {
  audit?: (kind: 'fetch' | 'socket') => NetworkTrace;
  lifetime: Lifetime;
  platform: Platform;
  /** The app's own network stack, where the client has one. */
  send?: SendRequest;
  /** Throws unless the plugin has the `net` capability now. */
  check: () => void;
  /** Whether the plugin may use a server without asking the user. */
  allowed: (url: URL) => boolean;
  /** Asks the user if needed. Rejects for a server the plugin may not use. */
  allow: (url: URL, signal: AbortSignal) => Promise<AbortSignal>;
  /** Whether the browser could send AFFiNE's cookies or token along. */
  isApp: (url: URL, anyPort: boolean) => boolean;
};

const redirects = new Set([301, 302, 303, 307, 308]);
const withoutBody = new Set([204, 205, 304]);
const maxRedirects = 20;
const maxBody = 100 * 1024 * 1024;
const partSize = 1024 * 1024;

function parseAddress(value: string | URL, protocols: string[]) {
  let url: URL | undefined;
  try {
    // A relative address would mean the AFFiNE server.
    url = new URL(value);
  } catch {
    // Reported below without the address, which can hold a key.
  }
  if (!url || !protocols.includes(url.protocol)) {
    throw new PluginError(
      'invalid',
      `Expected a full ${protocols.join(' or ')} address`
    );
  }
  if (url.username || url.password) {
    throw new PluginError('invalid', 'Send credentials in a header');
  }
  return url;
}

function unreachable(url: URL, cause: unknown, detail: string) {
  return typeof navigator !== 'undefined' && navigator.onLine === false
    ? new PluginError('offline', 'This device is offline', { cause })
    : new PluginError('unavailable', `Could not reach ${url.host}. ${detail}`, {
        cause,
      });
}

function readHeaders(values: [string, string][]) {
  const headers = new Headers();
  for (const [name, value] of values) {
    try {
      headers.append(name, value);
    } catch {
      // A server can send bytes that no page may hold.
    }
  }
  return headers;
}

/**
 * The body of a request. Browsers report one that cannot be read as they
 * report a server that is down, so `check` throws the real reason if there is
 * one.
 */
function requestBody(
  body: RequestInit['body'],
  signal: AbortSignal
): { content: RequestInit['body']; check: () => Promise<void> } {
  const kind = Object.prototype.toString.call(body).slice(8, -1);
  if (kind !== 'ReadableStream') {
    return {
      content: body,
      check: async () => {
        // Only these can refer to files. Reading all of it finds a file
        // anywhere inside, and keeps nothing in memory.
        if (!['Blob', 'File', 'FormData'].includes(kind)) {
          return;
        }
        const reader = new Response(body).body?.getReader();
        try {
          while (
            reader &&
            !(await abortable(signal, readSource(reader.read()))).done
          );
        } finally {
          reader?.cancel().catch(() => {});
        }
      },
    };
  }
  const stream = body as ReadableStream<unknown>;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let failure: { error: unknown } | undefined;
  return {
    content: new ReadableStream(
      {
        pull: async controller => {
          try {
            reader ??= stream.getReader();
            const { done, value } = await abortable(signal, reader.read());
            if (done) {
              controller.close();
              return;
            }
            if (
              Object.prototype.toString.call(value) !== '[object Uint8Array]'
            ) {
              throw new PluginError(
                'invalid',
                'A body stream must contain Uint8Array chunks'
              );
            }
            controller.enqueue(value);
          } catch (error) {
            failure = { error };
            reader?.cancel(error).catch(() => {});
            throw error;
          }
        },
        cancel: reason => (reader ?? stream).cancel(reason),
      },
      { highWaterMark: 0 }
    ),
    check: async () => {
      if (failure) {
        throw failure.error;
      }
    },
  };
}

/** Requests through the app itself, which CORS does not limit. */
class NativeRequest {
  private readonly id = crypto.randomUUID();

  constructor(
    private readonly send: SendRequest,
    private readonly url: URL,
    private readonly signal: AbortSignal
  ) {}

  private async ask(request: NetRequest) {
    let answer: NetResponse;
    try {
      answer = await abortable(this.signal, this.send(request));
    } catch (cause) {
      this.signal.throwIfAborted();
      throw unreachable(this.url, cause, 'The app did not answer.');
    }
    if (answer.ok) {
      return answer;
    }
    const { code, message } = answer;
    throw code === 'unavailable'
      ? unreachable(this.url, undefined, message)
      : new PluginError(
          code,
          code === 'timeout'
            ? `${this.url.host} did not answer in time`
            : message
        );
  }

  close() {
    this.send({ type: 'close', id: this.id }).catch(console.warn);
  }

  async open(method: string, headers: Headers, body: Blob) {
    const { id, url } = this;
    try {
      for (let start = 0; start < body.size; start += partSize) {
        // A slice, or a file inside a Blob, is first read here.
        const part = await readSource(
          body.slice(start, start + partSize).arrayBuffer()
        );
        await this.ask({ type: 'write', id, data: new Uint8Array(part) });
      }
      const answer = await this.ask({
        type: 'open',
        id,
        url: url.href,
        method,
        headers: [...headers],
      });
      return {
        status: answer.status ?? 0,
        statusText: answer.statusText ?? '',
        headers: readHeaders(answer.headers ?? []),
      };
    } catch (error) {
      // The app holds the parts that it already has.
      this.close();
      throw error;
    }
  }

  /** Reads as fast as the plugin does. */
  body() {
    const { id, signal } = this;
    let stop = () => {};
    return new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        start: controller => {
          const abort = () => {
            controller.error(signal.reason);
            this.close();
          };
          signal.addEventListener('abort', abort, { once: true });
          stop = () => signal.removeEventListener('abort', abort);
        },
        pull: async controller => {
          try {
            const { data } = await this.ask({ type: 'read', id });
            if (data) {
              controller.enqueue(new Uint8Array(data));
            } else {
              stop();
              controller.close();
            }
          } catch (error) {
            stop();
            this.close();
            // After an abort the stream has already failed with its reason.
            signal.throwIfAborted();
            throw error;
          }
        },
        cancel: () => {
          stop();
          this.close();
        },
      },
      { highWaterMark: 0 }
    );
  }
}

async function nativeFetch(
  { send, allow }: NetworkOptions & { send: SendRequest },
  request: Request,
  stop: AbortSignal,
  checkBody: () => Promise<void>,
  trace?: NetworkTrace
) {
  let body: Blob;
  try {
    body = await abortable(stop, readSource(request.blob()));
  } catch (error) {
    stop.throwIfAborted();
    await checkBody();
    throw error;
  }
  if (body.size > maxBody) {
    throw new PluginError('limit', 'A request can hold at most 100 MB');
  }
  let { method } = request;
  let headers = new Headers(request.headers);
  let url = new URL(request.url);
  url.hash = '';
  for (let count = 0; ; count++) {
    // A user can take the permission away while the request is under way.
    trace?.visit(url);
    const signal = AbortSignal.any([stop, await allow(url, stop)]);
    const exchange = new NativeRequest(send, url, signal);
    const answer = await exchange.open(method, headers, body);
    const { status } = answer;
    const location = redirects.has(status) && answer.headers.get('location');
    if (!location || request.redirect === 'manual') {
      if (status < 200 || status > 599) {
        exchange.close();
        throw unreachable(url, undefined, `Unexpected status ${status}.`);
      }
      const empty = withoutBody.has(status) || method === 'HEAD';
      if (empty) {
        exchange.close();
      }
      const response = new Response(empty ? null : exchange.body(), {
        status,
        statusText: answer.statusText.replace(/[^\t\x20-\x7e]/g, ''),
        headers: answer.headers,
      });
      return Object.defineProperties(response, {
        url: { value: url.href },
        redirected: { value: count > 0 },
      });
    }
    exchange.close();
    const next = redirectTarget(location, url);
    if (request.redirect === 'error' || count === maxRedirects) {
      throw unreachable(url, undefined, `It redirects to ${next.host}.`);
    }
    if (
      (status === 303 && method !== 'GET' && method !== 'HEAD') ||
      (status < 303 && method === 'POST')
    ) {
      method = 'GET';
      body = new Blob();
      headers = new Headers(
        [...headers].filter(([name]) => !name.startsWith('content-'))
      );
    }
    if (next.origin !== url.origin) {
      headers.delete('authorization');
    }
    url = next;
  }
}

function redirectTarget(location: string, from: URL) {
  const next = URL.canParse(location, from.href)
    ? new URL(location, from)
    : undefined;
  if (
    !next ||
    !['http:', 'https:'].includes(next.protocol) ||
    (from.protocol === 'https:' && next.protocol === 'http:')
  ) {
    throw unreachable(
      from,
      undefined,
      'It redirects to an address without HTTPS.'
    );
  }
  return next;
}

async function browserFetch(
  { allow, allowed, isApp, platform }: NetworkOptions,
  request: Request,
  stop: AbortSignal,
  checkBody: () => Promise<void>,
  credentials?: RequestCredentials,
  trace?: NetworkTrace
) {
  const url = new URL(request.url);
  const signal = AbortSignal.any([stop, await allow(url, stop)]);
  signal.throwIfAborted();
  // The mobile apps add the AFFiNE token to requests that allow credentials.
  const web = platform === 'web' || platform === 'mobile';
  let response: Response;
  try {
    response = await fetch(request, {
      signal,
      credentials:
        web && credentials && !isApp(url, true) ? credentials : 'omit',
    });
  } catch (error) {
    signal.throwIfAborted();
    const failure = unreachable(
      url,
      error,
      'It may be down, or not allow requests from this app (CORS).'
    );
    if (failure.code !== 'offline') {
      await checkBody();
    }
    throw failure;
  }
  // A browser follows redirects by itself and names only the last address.
  if (response.redirected) {
    const last = new URL(response.url);
    trace?.visit(last);
    if (!allowed(last)) {
      await response.body?.cancel();
      // Asking now would come after the request.
      throw new PluginError(
        'permission_denied',
        `${url.host} redirects to ${last.host}, which this plugin may not use`
      );
    }
  }
  return response;
}

async function openSocket(
  { lifetime, allow, isApp, platform }: NetworkOptions,
  url: URL,
  protocols: string | string[] | undefined,
  stop: AbortSignal
) {
  const web = platform === 'web' || platform === 'mobile';
  // A socket cannot leave out the cookies of its host name, whatever the port.
  if (isApp(url, web)) {
    throw new PluginError(
      'permission_denied',
      'A socket to an AFFiNE server would act as the user'
    );
  }
  const signal = AbortSignal.any([stop, await allow(url, stop)]);
  signal.throwIfAborted();
  let socket: WebSocket;
  try {
    socket = new WebSocket(url, protocols);
  } catch (error) {
    throw new PluginError(
      error instanceof DOMException && error.name === 'SecurityError'
        ? 'unavailable'
        : 'invalid',
      error instanceof Error ? error.message : String(error),
      { cause: error }
    );
  }
  const subscription = lifetime.add(() => {
    signal.removeEventListener('abort', subscription.dispose);
    socket.close(1000);
  }, 'socket');
  signal.addEventListener('abort', subscription.dispose, { once: true });
  socket.addEventListener('close', subscription.dispose, { once: true });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener(
      'close',
      () => reject(unreachable(url, undefined, 'The connection failed.')),
      { once: true }
    );
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
  return Object.assign(socket, { dispose: subscription.dispose });
}

export function networkAPI(options: NetworkOptions) {
  const { lifetime, check, send } = options;
  // Keep the existing synchronous capability check before parsing an address.
  const begin = (kind: 'fetch' | 'socket') => {
    const trace = options.audit?.(kind);
    try {
      check();
      return trace;
    } catch (error) {
      trace?.finish(failedAccess(error));
      throw error;
    }
  };
  const until = (signal?: AbortSignal | null) =>
    signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  return {
    mode: send ? ('native' as const) : ('browser' as const),
    fetch: (address: string | URL, init: RequestInit = {}) => {
      const trace = begin('fetch');
      return (async (): Promise<Response> => {
        const url = parseAddress(address, ['https:', 'http:']);
        trace?.visit(url);
        const stop = until(init.signal);
        stop.throwIfAborted();
        let request: Request;
        const body = requestBody(init.body, stop);
        const create = (body: RequestInit['body']) =>
          new Request(url, { ...init, body, mode: 'cors', signal: null });
        try {
          request = create(init.body);
          if (body.content !== init.body) {
            // The first one has checked that the stream can be sent.
            request = create(body.content);
          }
        } catch (error) {
          throw new PluginError(
            'invalid',
            error instanceof Error ? error.message : String(error),
            { cause: error }
          );
        }
        return send
          ? nativeFetch({ ...options, send }, request, stop, body.check, trace)
          : browserFetch(
              options,
              request,
              stop,
              body.check,
              init.credentials,
              trace
            );
      })().then(
        response => {
          trace?.finish(response.status >= 400 ? 'failed' : 'finished');
          return response;
        },
        error => {
          trace?.finish(failedAccess(error));
          throw error;
        }
      );
    },
    connect: (
      address: string | URL,
      {
        protocols,
        signal,
      }: { protocols?: string | string[]; signal?: AbortSignal } = {}
    ) => {
      const trace = begin('socket');
      return (async () => {
        try {
          const url = parseAddress(address, ['wss:', 'ws:']);
          trace?.visit(url);
          const socket = await openSocket(
            options,
            url,
            protocols,
            until(signal)
          );
          trace?.finish('finished');
          return socket;
        } catch (error) {
          trace?.finish(failedAccess(error));
          throw error;
        }
      })();
    },
  };
}
