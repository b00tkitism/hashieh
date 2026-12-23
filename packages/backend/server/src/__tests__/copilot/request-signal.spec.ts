import { once } from 'node:events';
import { createServer, get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ExecutionContext } from 'ava';
import test from 'ava';
import type { Request } from 'express';

import { getSignal } from '../../plugins/copilot/utils';

async function connect(t: ExecutionContext) {
  const server = createServer().listen(0, '127.0.0.1');
  t.teardown(() => server.close());
  await once(server, 'listening');
  const client = get({
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
  });
  client.on('error', () => {});
  const [request] = (await once(server, 'request')) as [IncomingMessage];
  request.socket.on('error', () => {});
  return {
    client,
    socket: request.socket,
    observe() {
      const { signal, onConnectionClosed } = getSignal(request as Request);
      const closed: boolean[] = [];
      onConnectionClosed(aborted => closed.push(aborted));
      return { signal, closed };
    },
  };
}

for (const [name, stop] of [
  ['an orderly close', 'destroy'],
  ['a reset', 'resetAndDestroy'],
] as const) {
  test(`a handler learns of ${name} only if it had started`, async t => {
    const { client, socket, observe } = await connect(t);
    const early = observe();
    t.deepEqual(early.closed, []);
    // `once` from node:events would reject at the error of a reset.
    const closed = new Promise(resolve => socket.once('close', resolve));
    client.socket?.[stop]();
    await closed;
    const aborted = stop === 'resetAndDestroy';
    t.deepEqual(early.closed, [aborted]);
    t.is(early.signal.aborted, aborted);

    // What starts now is stored and charged, so it has to be answered as well.
    const late = observe();
    t.deepEqual(late.closed, []);
    t.false(late.signal.aborted);
  });
}

test('a close is still orderly if the handler starts between its two events', async t => {
  const { client, socket, observe } = await connect(t);
  const closed = once(socket, 'close');
  const ended = once(socket, 'end');
  client.socket?.destroy();
  await ended;
  t.false(socket.closed);
  const between = observe();
  await closed;
  t.deepEqual(between.closed, [false]);
  t.false(between.signal.aborted);
});
