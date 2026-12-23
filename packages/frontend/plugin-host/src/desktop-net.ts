import { PassThrough, pipeline, type Readable } from 'node:stream';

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
  connection?: Connection;
  abort?: () => void;
  body?: AsyncIterator<Buffer>;
};
/** What a request occupies until its response has arrived completely. */
type Connection = { origin: string; pool: number; answered: boolean };
type Waiting = { origin: string; start: (connection: Connection) => void };

// A page that drops a response does not say so.
const idleMs = 5 * 60_000;
const maxUnread = 32;
const readAhead = 512 * 1024;

// Chromium opens 6 connections to a server, and the streams of one HTTP/2
// connection share 15 MB. Unread responses would use these up, and the next
// request to that server, of any plugin, would wait without end. So only a few
// requests share a pool, and further ones get another pool.
const maxUnanswered = 6;
const maxPerPool = 2;
const connections = new Set<Connection>();
const waiting = new Set<Waiting>();

function startWaiting() {
  for (const next of waiting) {
    const { origin, start } = next;
    const same = [...connections].filter(value => value.origin === origin);
    if (same.filter(({ answered }) => !answered).length >= maxUnanswered) {
      continue;
    }
    let pool = 0;
    while (same.filter(value => value.pool === pool).length >= maxPerPool) {
      pool++;
    }
    const connection = { origin, pool, answered: false };
    waiting.delete(next);
    connections.add(connection);
    start(connection);
  }
}

function release(connection: Connection) {
  if (connections.delete(connection)) {
    startWaiting();
  }
}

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
        return {
          ok: false,
          code: 'unavailable',
          message:
            'The app closed this response. It was unread for too long, or too many others were.',
        };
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

  /** Keeps the latest responses that the page may still read. */
  private closeUnread() {
    const unread = [...this.exchanges].filter(
      ([, { busy, connection }]) =>
        !busy && connection?.answered && connections.has(connection)
    );
    unread.sort(([, a], [, b]) => a.used - b.used);
    for (const [id] of unread.slice(0, -maxUnread)) {
      this.close(id);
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
      const start = (connection: Connection) => {
        exchange.connection = connection;
        const fail = (error: Error) => {
          release(connection);
          reject(error);
        };
        try {
          const request = net.request({
            method,
            url,
            // The app adds the user's AFFiNE token to requests of its own
            // session. These are separate, in memory, and get no cookies.
            session: session.fromPartition(
              `affine-plugin-net-${connection.pool}`,
              { cache: false }
            ),
            credentials: 'omit',
            redirect: 'manual',
            referrerPolicy: 'no-referrer',
          });
          for (const [name, value] of headers) {
            request.setHeader(name, value);
          }
          exchange.abort = () => {
            request.abort();
            fail(new Error('Request closed'));
          };
          request.on('redirect', (status, _method, _url, values) => {
            // Not following it here ends the request.
            release(connection);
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
            // A small response needs no connection until the page reads it.
            const body = pipeline(
              response as unknown as Readable,
              new PassThrough({ highWaterMark: readAhead }),
              // Also hears an error that nobody else does, which would end the
              // app. The next read still reports it.
              () => release(connection)
            );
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
            connection.answered = true;
            this.closeUnread();
            startWaiting();
          });
          request.on('error', fail);
          request.on('abort', () => fail(new Error('Request closed')));
          request.end(Buffer.concat(exchange.parts.splice(0)));
        } catch (error) {
          fail(error as Error);
        }
      };
      const next: Waiting = { origin: new URL(url).origin, start };
      exchange.abort = () => {
        waiting.delete(next);
        reject(new Error('Request closed'));
      };
      waiting.add(next);
      startWaiting();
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
