import type * as Y from 'yjs';

import {
  type Delivery,
  type SyncedOptions,
  watchDelivery,
  whenSynced,
} from './delivery';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { copy, type Json } from './json';
import { assertSynchronous, invoke } from './lifetime';
import { writableChanges } from './storage-writable';
import { transact } from './transactions';

/** Where a plugin's values are now. */
export type Place = {
  doc: Y.Doc;
  /** The name of the document for the sync engine. */
  docId: string;
  map: Y.Map<Json>;
};

type Source = {
  /** For diagnostics, such as `storage.workspace`. */
  name: string;
  /** Put before each key, for a map that others look into as well. */
  prefix?: string;
  /** Throws if there is no such place, or the user may not do this. */
  open(write: boolean): Place;
  /** Undefined while there is none. */
  current(): Place | undefined;
  /** Calls back when `current` may give another place. */
  watch(changed: () => void): () => void;
};

/** Key-value storage in one shared map. Every key merges on its own. */
export function syncedStorage(
  { binding, id, lifetime, check, watchGrants }: DataContext,
  { name, prefix = '', current, watch, ...source }: Source
) {
  const open = (write: boolean) => {
    check('storage');
    return source.open(write);
  };
  const kind = `event:${name}`;
  /** The place of the transaction that is running. */
  let writing: Place | undefined;

  // Listeners stay when another place opens.
  const follow = (attach: (place: Place) => () => void) => {
    let detach: (() => void) | undefined;
    let attached: Y.Doc | undefined;
    const stop = () => {
      detach?.();
      detach = attached = undefined;
    };
    const start = () => {
      const place = current();
      if (place?.doc !== attached) {
        stop();
        attached = place?.doc;
        detach = place && attach(place);
      }
    };
    start();
    const unwatch = watch(start);
    return () => {
      unwatch();
      stop();
    };
  };
  const names = (keys: Iterable<string>) =>
    [...keys].flatMap(key =>
      key.startsWith(prefix) ? [key.slice(prefix.length)] : []
    );
  const stored = (key: string) => {
    if (typeof key !== 'string') {
      throw new PluginError('invalid', 'A key must be a string');
    }
    return prefix + key;
  };
  const write = (change: (map: Y.Map<Json>) => unknown) => {
    if (writing) {
      change(writing.map);
      return;
    }
    const { doc, map } = open(true);
    doc.transact(() => void change(map), id);
  };
  const run = (fn: () => unknown) => {
    if (writing) {
      throw new PluginError('invalid', 'Nested transaction');
    }
    const place = open(true);
    transact(place.doc, id, () => {
      writing = place;
      try {
        assertSynchronous(fn(), 'Transactions');
      } finally {
        writing = undefined;
      }
    });
  };

  const canWrite = () => {
    try {
      open(true);
      return true;
    } catch {
      return false;
    }
  };

  return {
    get canWrite() {
      return canWrite();
    },
    onDidChangeWritable(fn: (writable: boolean) => void) {
      check('storage');
      return writableChanges(
        lifetime,
        `${kind}.writable`,
        canWrite,
        [
          watch,
          binding.accessChanged.subscribe,
          ...(watchGrants ? [watchGrants] : []),
        ],
        fn
      );
    },
    get: (key: string) => copy(open(false).map.get(stored(key))),
    entries: (): Record<string, Json> => {
      const { map } = open(false);
      return copy(
        Object.fromEntries(
          names(map.keys()).map(key => [key, map.get(prefix + key) as Json])
        )
      );
    },
    set(key: string, value: Json) {
      const name = stored(key);
      // Untyped callers pass undefined, which JSON does not have.
      const saved: Json | undefined = copy(value);
      write(map =>
        saved === undefined ? map.delete(name) : map.set(name, saved)
      );
    },
    delete(key: string) {
      const name = stored(key);
      write(map => map.delete(name));
    },
    clear() {
      write(map => names(map.keys()).forEach(key => map.delete(prefix + key)));
    },
    transact: run,
    onDidChange(fn: (keys: string[], change: { local: boolean }) => void) {
      check('storage');
      const notify = lifetime.timed(kind, fn);
      const stop = follow(({ map }) => {
        const changed = ({ keysChanged, transaction }: Y.YMapEvent<Json>) => {
          const keys = names(keysChanged);
          if (keys.length) {
            invoke(
              () => notify(keys, { local: transaction.local }),
              'Plugin event failed'
            );
          }
        };
        map.observe(changed);
        return () => map.unobserve(changed);
      });
      return lifetime.add(stop, kind);
    },
    watchDelivery(fn: (state: Delivery) => void) {
      check('storage');
      const notify = lifetime.timed(`${kind}.delivery`, fn);
      const stop = follow(({ doc, docId, map }) => {
        const watch = watchDelivery(
          binding.require().engine.doc,
          docId,
          doc,
          ({ local, changed }) =>
            local && [...changed.keys()].some(type => Object.is(type, map)),
          notify,
          cleanup => ({ dispose: cleanup })
        );
        return watch.dispose;
      });
      return lifetime.add(stop, `${kind}.delivery`);
    },
    async whenSynced(options: SyncedOptions = {}) {
      const { doc, docId } = open(false);
      await whenSynced(
        binding.require().engine.doc,
        docId,
        options,
        cleanup => {
          const close = watch(() => {
            if (current()?.doc !== doc) {
              token.dispose();
            }
          });
          const token = lifetime.add(() => {
            close();
            cleanup();
          }, `${kind}.delivery`);
          return token;
        }
      );
    },
  };
}
