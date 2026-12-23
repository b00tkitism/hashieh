import type { Readable } from 'node:stream';

import { net, session, type WebContents } from 'electron';

import type { NetRequest, NetResponse } from '../types/preload';

type OpenRequest = Extract<NetRequest, { type: 'open' }>;
type Answer = { status: number; statusText: string; headers: Header[] };
type Header = [string, string];
type Exchange = {
  /** The request body, until it is sent. */
  parts: Uint8Array[];
  busy: boolean;
  used: number;
  abort?: () => void;
  body?: AsyncIterator<Buffer>;
};

// A page that drops a response does not say so.
const idleMs = 5 * 60_000;

/** The requests of one page. */
class DesktopNet {
  private readonly exchanges = new Map<string, Exchange>();

  // Electron sends only the text of an error to the page, so return a code.
  async run(request: NetRequest): Promise<NetResponse> {
    const { id } = request;
    if (request.type === 'close') {
      this.close(id);
      return { ok: true };
    }
    let exchange = this.exchanges.get(id);
    if (!exchange) {
      if (request.type === 'read') {
        return { ok: false, code: 'unavailable', message: 'Response closed' };
      }
      this.closeIdle();
      exchange = { parts: [], busy: false, used: Date.now() };
      this.exchanges.set(id, exchange);
    }
    exchange.busy = true;
    try {
      if (request.type === 'write') {
        exchange.parts.push(request.data);
        return { ok: true };
      }
      if (request.type === 'open') {
        return { ok: true, ...(await this.open(exchange, request)) };
      }
      const next = await exchange.body?.next();
      if (!next || next.done) {
        this.exchanges.delete(id);
        return { ok: true };
      }
      return { ok: true, data: new Uint8Array(next.value) };
    } catch (error) {
      this.close(id);
      return failure(error);
    } finally {
      exchange.busy = false;
      exchange.used = Date.now();
    }
  }

  closeAll() {
    for (const id of this.exchanges.keys()) {
      this.close(id);
    }
  }

  private closeIdle() {
    const before = Date.now() - idleMs;
    for (const [id, { busy, used }] of this.exchanges) {
      if (!busy && used < before) {
        this.close(id);
      }
    }
  }

  private close(id: string) {
    const exchange = this.exchanges.get(id);
    this.exchanges.delete(id);
    exchange?.abort?.();
  }

  private open(exchange: Exchange, { url, method, headers }: OpenRequest) {
    if (!/^https?:$/.test(new URL(url).protocol)) {
      throw new TypeError('Expected an http or https address');
    }
    return new Promise<Answer>((resolve, reject) => {
      const request = net.request({
        method,
        url,
        // The app adds the user's AFFiNE token to requests of its own session.
        // This one is separate, in memory, and gets no cookies.
        session: session.fromPartition('affine-plugin-net', { cache: false }),
        credentials: 'omit',
        redirect: 'manual',
        referrerPolicy: 'no-referrer',
      });
      for (const [name, value] of headers) {
        request.setHeader(name, value);
      }
      exchange.abort = () => request.abort();
      request.on('redirect', (status, _method, _url, values) => {
        // Not following it here ends the request.
        resolve({
          status,
          statusText: '',
          headers: Object.entries(values).flatMap(([name, list]) =>
            [list].flat().map((value): Header => [name, value])
          ),
        });
      });
      request.on('response', response => {
        const { rawHeaders, statusCode, statusMessage } = response;
        const body = response as unknown as Readable;
        // The iterator listens only once the page reads, and an error that
        // nobody hears ends the app. The next read still reports it.
        body.on('error', () => {});
        exchange.body = body[Symbol.asyncIterator]();
        resolve({
          status: statusCode,
          statusText: statusMessage,
          headers: Array.from(
            { length: rawHeaders.length / 2 },
            (_, index): Header => [
              rawHeaders[index * 2],
              rawHeaders[index * 2 + 1],
            ]
          ),
        });
      });
      request.on('error', reject);
      request.on('abort', () => reject(new Error('Request closed')));
      request.end(Buffer.concat(exchange.parts.splice(0)));
    });
  }
}

function failure(error: unknown): NetResponse {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    code: message.startsWith('net::ERR_')
      ? message.includes('TIMED_OUT')
        ? 'timeout'
        : 'unavailable'
      : error instanceof TypeError
        ? 'invalid'
        : 'unavailable',
    message,
  };
}

const pages = new WeakMap<WebContents, DesktopNet>();

export function desktopNet(sender: WebContents, request: NetRequest) {
  let page = pages.get(sender);
  if (!page) {
    const created = new DesktopNet();
    page = created;
    pages.set(sender, created);
    // A closed or reloaded page cannot read its responses any more.
    sender.on('did-navigate', () => created.closeAll());
    sender.once('destroyed', () => created.closeAll());
  }
  return page.run(request);
}
