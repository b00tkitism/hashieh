import type { Store } from '@blocksuite/affine/store';

import { copy, type Json } from './json';
import { type Disposable, invoke } from './lifetime';

type State = Record<string, Json>;
type Peer = { id: string; name: string; data: State };
type Update = { peers: Peer[]; disconnected: string[] };
type Options = { scopeKey?: string };

// Keep awareness transient and plugin-scoped. The wire key is configurable
// so clients migrating from an existing protocol can see older peers.
export function presence(
  field: string,
  active: (id: string, write: boolean) => Store,
  subscribe: (cleanup: () => void, id: string, activeOnly: true) => Disposable
) {
  function channel(id: string, options?: Options) {
    const key = options?.scopeKey ?? 'blockId';
    if (!/^[a-z][a-zA-Z0-9_]{0,62}$/.test(key) || key === 'session') {
      throw new Error('Invalid presence scope');
    }
    const store = active(id, false);
    const { awareness } = store.awarenessStore;
    const check = (write: boolean) => {
      if (active(id, write) !== store) {
        throw new Error('Editor changed');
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
          (typeof data?.[key] === 'string' && data[key] !== id)
        ) {
          known.delete(client);
          missing.delete(client);
        } else if (data?.[key] === id) {
          const name = state.user?.name;
          known.add(client);
          missing.delete(client);
          peers.push({
            id: String(client),
            name:
              typeof name === 'string' && name.trim()
                ? name.slice(0, 100)
                : `Editor ${client}`,
            data: copy(data),
          });
        }
      }
      // Disappearance alone cannot prove that a collaborator chose Leave.
      return { peers, disconnected: [...missing].map(String) };
    };
    return { key, awareness, check, read };
  }
  return {
    peers(id: string, options?: Options) {
      return channel(id, options).read(new Set()).peers;
    },
    join(id: string, callback: (update: Update) => void, options?: Options) {
      const { key, awareness, check, read } = channel(id, options);
      check(true);
      const session = crypto.randomUUID();
      const known = new Set<number>();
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
        const message = { ...copy(data), [key]: id, session };
        if (new TextEncoder().encode(JSON.stringify(message)).length > 8192) {
          throw RangeError('Presence exceeds 8 KiB');
        }
        awareness.setLocalStateField(field, message);
      };
      const token = subscribe(
        () => {
          disposed = true;
          awareness.off('change', changed);
          known.clear();
          if (owns()) {
            awareness.setLocalStateField(field, null);
          }
        },
        id,
        true
      );
      try {
        awareness.on('change', changed);
        publish({});
        notify();
      } catch (error) {
        token.dispose();
        throw error;
      }
      return {
        dispose: token.dispose,
        update(data: State) {
          if (disposed || !owns()) {
            throw new Error('Presence session closed');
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
