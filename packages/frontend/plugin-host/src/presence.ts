import type { Store } from '@blocksuite/affine/store';

import { PluginError } from './errors';
import { copy, type Json } from './json';
import { type Disposable, invoke } from './lifetime';

type State = Record<string, Json>;
type Peer = { id: string; name: string; data: State };
type Update = { peers: Peer[]; disconnected: string[] };
const publishers = new WeakMap<object, Map<string, Disposable>>();

// Keep awareness transient and plugin-scoped.
export function presence(
  field: string,
  active: (id: string, write: boolean) => Store,
  subscribe: (cleanup: () => void, id: string, activeOnly: true) => Disposable
) {
  function channel(id: string) {
    const store = active(id, false);
    const { awareness } = store.awarenessStore;
    const check = (write: boolean) => {
      if (active(id, write) !== store) {
        throw new PluginError('closed', 'Editor changed');
      }
    };
    const read = (known: Set<number>): Update => {
      const peers: Peer[] = [];
      const missing = new Set(known);
      for (const [client, state] of awareness.getStates()) {
        if (client === awareness.clientID) {
          continue;
        }
        const data = state[field] as State | null | undefined;
        if (
          data === null ||
          (typeof data?.blockId === 'string' && data.blockId !== id)
        ) {
          known.delete(client);
          missing.delete(client);
        } else if (data?.blockId === id) {
          const name = state.user?.name;
          known.add(client);
          missing.delete(client);
          const payload = copy(data);
          delete payload.__affinePulse;
          peers.push({
            id: String(client),
            name:
              typeof name === 'string' && name.trim()
                ? name.slice(0, 100)
                : `Editor ${client}`,
            data: payload,
          });
        }
      }
      // Disappearance alone cannot prove that a collaborator chose Leave.
      return { peers, disconnected: [...missing].map(String) };
    };
    return { awareness, check, read };
  }
  return {
    peers(id: string) {
      return channel(id).read(new Set()).peers;
    },
    join(id: string, callback: (update: Update) => void) {
      const { awareness, check, read } = channel(id);
      check(true);
      const session = crypto.randomUUID();
      const known = new Set<number>();
      const slots = publishers.get(awareness) ?? new Map<string, Disposable>();
      publishers.set(awareness, slots);
      let pulse = 0;
      let renewal: ReturnType<typeof setTimeout> | undefined;
      let disposed = false;
      const owns = () =>
        awareness.getLocalState()?.[field]?.session === session;
      const notify = () => {
        if (!disposed && owns()) {
          invoke(() => callback(read(known)), 'Presence listener failed');
        }
      };
      const changed = ({
        added,
        updated,
        removed,
      }: {
        added: number[];
        updated: number[];
        removed: number[];
      }) => {
        if (
          [...added, ...updated, ...removed].some(
            peer => peer !== awareness.clientID
          )
        ) {
          notify();
        }
      };
      const publish = (data: State) => {
        const message = {
          ...copy(data),
          blockId: id,
          session,
          __affinePulse: pulse,
        };
        if (new TextEncoder().encode(JSON.stringify(message)).length > 8192) {
          throw new PluginError('limit', 'Presence exceeds 8 KiB');
        }
        awareness.setLocalStateField(field, message);
      };
      const token = subscribe(
        () => {
          disposed = true;
          clearTimeout(renewal);
          if (slots.get(field)?.dispose === release) {
            slots.delete(field);
          }
          awareness.off('change', changed);
          known.clear();
          if (owns()) {
            awareness.setLocalStateField(field, null);
          }
        },
        id,
        true
      );
      function release() {
        token.dispose();
      }
      // The sync bridge forwards awareness changes. An identical Yjs
      // keepalive is not a change, so idle peers would expire after 30s.
      // Change one host-owned bit, retaining the plugin's latest data.
      const renew = () => {
        const latest = awareness.getLocalState()?.[field];
        if (disposed || latest?.session !== session) {
          token.dispose();
          return;
        }
        try {
          check(true);
          pulse = 1 - pulse;
          publish(latest as State);
          if (!disposed) {
            renewal = setTimeout(renew, 10000);
          }
        } catch {
          token.dispose();
        }
      };
      try {
        awareness.on('change', changed);
        publish({});
        if (disposed || !owns()) {
          throw new PluginError('closed', 'Presence session closed');
        }
        slots.get(field)?.dispose();
        slots.set(field, { dispose: release });
        renewal = setTimeout(renew, 1000);
        notify();
      } catch (error) {
        token.dispose();
        throw error;
      }
      return {
        get active() {
          return !disposed && owns();
        },
        dispose: token.dispose,
        update(data: State) {
          if (disposed || !owns()) {
            throw new PluginError('closed', 'Presence session closed');
          }
          try {
            check(true);
          } catch (error) {
            token.dispose();
            throw error;
          }
          publish(data);
        },
      };
    },
  };
}
