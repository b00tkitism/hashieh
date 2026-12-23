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
type Unread = {
  page: DesktopNet;
  id: string;
  pool: number;
  used: number;
};
/** What a request occupies until its response has arrived completely. */
type Connection = { origin: string; pool: number; answered: boolean };

// A page that drops a response does not say so.
const idleMs = 5 * 60_000;
// Unread responses that share a pool end earlier, but not while the page may
// only be busy with others that arrived together.
const unreadMs = 10_000;
const readAhead = 512 * 1024;

// Chromium opens 6 connections to a server, and the streams of one HTTP/2
// connection share 15 MB. An unread response takes up to 6 MB of them, and
// Chromium can keep back another 7.5 MB that ended responses used. So with two
// unread responses the next request to that server, of any plugin in any tab,
// could wait without end. That is why requests spread over the pools, and only
// one response in each may stay unread, of any server, because several names can
// share a connection. No request waits here: how many a server takes at once is
// up to Chromium and the server.
const maxPools = 32;
const connections = new Set<Connection>();

function connect(origin: string) {
  const used = Array.from({ length: maxPools }, () => 0);
  for (const connection of connections) {
    // Requests to other servers only decide between pools that are equal.
    used[connection.pool] += connection.origin === origin ? 1e6 : 1;
  }
  const pool = used.indexOf(Math.min(...used));
  const connection: Connection = { origin, pool, answered: false };
  connections.add(connection);
  return connection;
}

const pages = new Map<WebContents, DesktopNet>();
let unreadTimer: NodeJS.Timeout | undefined;

/** Keeps the latest response of each pool that the pages may still read. */
function closeUnread() {
  const taken = new Set<number>();
  const extra = [...pages.values()]
    .flatMap(page => page.unread())
    .sort((a, b) => a.used - b.used)
    .reverse()
    .filter(({ pool }) => taken.size === taken.add(pool).size);
  const before = Date.now() - unreadMs;
  const old = extra.filter(({ used }) => used <= before);
  for (const { page, id } of old) {
    page.close(id);
  }
  // Requests may be waiting for these connections, so do not rely on another
  // request to come.
  clearTimeout(unreadTimer);
  const next = Math.min(
    ...extra.filter(({ used }) => used > before).map(({ used }) => used)
  );
  if (next < Infinity) {
    unreadTimer = setTimeout(closeUnread, next - before);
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
      for (const page of pages.values()) {
        page.closeIdle();
      }
      closeUnread();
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
      // The page may stop reading here.
      closeUnread();
    }
  }

  closeAll() {
    for (const id of this.exchanges.keys()) {
      this.close(id);
    }
  }

  closeIdle() {
    const before = Date.now() - idleMs;
    for (const [id, { busy, used }] of this.exchanges) {
      if (!busy && used < before) {
        this.close(id);
      }
    }
  }

  /** The responses that occupy a connection while the page reads none of them. */
  unread(): Unread[] {
    return [...this.exchanges].flatMap(([id, { busy, used, connection }]) =>
      !busy && connection?.answered && connections.has(connection)
        ? { page: this, id, pool: connection.pool, used }
        : []
    );
  }

  close(id: string) {
    const exchange = this.exchanges.get(id);
    this.exchanges.delete(id);
    exchange?.abort?.();
  }

  private open(exchange: Exchange, { url, method, headers }: OpenRequest) {
    if (!/^https?:$/.test(new URL(url).protocol)) {
      throw new TypeError('Expected an http or https address');
    }
    return new Promise<Answer>((resolve, reject) => {
      const connection = connect(new URL(url).origin);
      exchange.connection = connection;
      const fail = (error: Error) => {
        connections.delete(connection);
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
          connections.delete(connection);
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
            () => connections.delete(connection)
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
          closeUnread();
        });
        request.on('error', fail);
        request.on('abort', () => fail(new Error('Request closed')));
        request.end(Buffer.concat(exchange.parts.splice(0)));
      } catch (error) {
        fail(error as Error);
      }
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

export function desktopNet(sender: WebContents, request: NetRequest) {
  let page = pages.get(sender);
  if (!page) {
    const created = new DesktopNet();
    page = created;
    pages.set(sender, created);
    // A closed or reloaded page cannot read its responses any more.
    sender.on('did-navigate', () => created.closeAll());
    sender.once('destroyed', () => {
      pages.delete(sender);
      created.closeAll();
    });
  }
  return page.run(request);
}
