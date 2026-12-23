import { once } from 'node:events';
import { createServer, get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import test from 'ava';
import type { Request } from 'express';

import { getSignal } from '../../plugins/copilot/utils';

for (const [name, stop] of [
  ['an orderly close', 'destroy'],
  ['a reset', 'resetAndDestroy'],
] as const) {
  test(`a handler that starts after ${name} learns the same as an earlier one`, async t => {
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

    const observe = () => {
      const { signal, onConnectionClosed } = getSignal(request as Request);
      const closed: boolean[] = [];
      onConnectionClosed(aborted => closed.push(aborted));
      return { signal, closed };
    };
    const early = observe();
    t.deepEqual(early.closed, []);
    client.socket?.[stop]();
    // `once` from node:events would reject at the error of a reset.
    await new Promise(resolve => request.socket.once('close', resolve));
    const late = observe();

    const aborted = stop === 'resetAndDestroy';
    for (const { signal, closed } of [early, late]) {
      t.deepEqual(closed, [aborted]);
      t.is(signal.aborted, aborted);
    }
  });
}
