import type { IsolatedCommand } from './isolated-contract';
import {
  evaluateIsolated,
  type IsolatedInbound,
  type IsolatedOutbound,
  isolatedReads,
} from './isolated-evaluate';

// A fresh, application-owned worker per command. No source text from a
// package is ever interpreted as JavaScript or used as an import URL.
let pending: IsolatedCommand | undefined;
let ended = false;
function send(message: IsolatedOutbound) {
  self.postMessage(message);
}
self.onmessage = ({ data }: MessageEvent<IsolatedInbound>) => {
  if (ended) return;
  try {
    if (data.kind === 'evaluate' && !pending) {
      pending = data.command;
      send({ kind: 'read', request: isolatedReads(pending) });
      return;
    }
    ended = true;
    if (data.kind === 'values' && pending) {
      send({ kind: 'review', result: evaluateIsolated(pending, data.values) });
      return;
    }
  } catch {
    ended = true;
  }
  send({ kind: 'error' });
};
