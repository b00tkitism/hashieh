import type { Host } from './host';
import { trustedServerKey } from './startup';

const channelName = 'affine-plugin-approvals';

function concerns(key: string | null) {
  // Clearing the whole storage reports no key.
  return (
    key === null ||
    key.endsWith(trustedServerKey) ||
    /:(enabled|installation):[^:]+$/.test(key)
  );
}

/**
 * Follow what the user decides about plugins in other windows. Storage events
 * report every change of an approval. The channel also reaches web views that
 * share storage without them; a message can arrive before the change itself,
 * so neither replaces the other.
 */
export function connectWindows(host: Host) {
  const check = () => host.reconcile();
  const controller = new AbortController();
  const { signal } = controller;
  let channel: BroadcastChannel | undefined;
  const open = () => {
    if (!channel && typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(channelName);
      channel.onmessage = check;
    }
  };
  // An open channel can keep a page out of the browser's cache.
  const close = () => {
    channel?.close();
    channel = undefined;
  };
  globalThis.addEventListener?.(
    'storage',
    event => {
      if (concerns((event as StorageEvent).key)) {
        check();
      }
    },
    { signal }
  );
  globalThis.addEventListener?.('pagehide', close, { signal });
  globalThis.addEventListener?.(
    'pageshow',
    event => {
      open();
      // A page in the cache hears of no change until it is shown again.
      if ((event as PageTransitionEvent).persisted) {
        check();
      }
    },
    { signal }
  );
  const off = host.decided.subscribe(() => channel?.postMessage(null));
  open();
  return () => {
    controller.abort();
    off();
    close();
  };
}
