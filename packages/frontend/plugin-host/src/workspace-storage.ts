import type * as Y from 'yjs';

import { workspaceBlobs } from './blobs';
import {
  type Delivery,
  type SyncedOptions,
  watchDelivery,
  whenSynced,
} from './delivery';
import type { DataContext } from './doc-handle';
import { copy, type Json } from './json';
import { invoke } from './lifetime';

export function workspaceStorage(
  context: DataContext,
  openDocument: Parameters<typeof workspaceBlobs>[1]
) {
  const { binding, id, lifetime, check } = context;
  const map = (write = false) => {
    check('storage');
    if (write) {
      check('workspace.write');
    }
    return (
      write ? binding.writable() : binding.require()
    ).rootYDoc.getMap<Json>('plugin:' + id);
  };

  // Listeners stay when another workspace opens.
  const follow = (attach: (target: Y.Map<Json>) => () => void) => {
    let detach: (() => void) | undefined;
    const stop = () => {
      detach?.();
      detach = undefined;
    };
    const start = () => {
      stop();
      if (binding.current) {
        detach = attach(map());
      }
    };
    start();
    const open = binding.opened.subscribe(start);
    const close = binding.closed.subscribe(stop);
    return () => {
      open();
      close();
      stop();
    };
  };

  return {
    workspace: {
      entries: () => copy(Object.fromEntries(map())),
      onDidChange(fn: (keys: string[], change: { local: boolean }) => void) {
        check('storage');
        const kind = 'event:storage.workspace';
        const notify = lifetime.timed(kind, fn);
        const stop = follow(target => {
          const changed = ({ keysChanged, transaction }: Y.YMapEvent<Json>) =>
            invoke(
              () => notify([...keysChanged], { local: transaction.local }),
              'Plugin event failed'
            );
          target.observe(changed);
          return () => target.unobserve(changed);
        });
        return lifetime.add(stop, kind);
      },
      watchDelivery(fn: (state: Delivery) => void) {
        check('storage');
        const kind = 'event:storage.workspace.delivery';
        const notify = lifetime.timed(kind, fn);
        const stop = follow(target => {
          const { id: docId, engine, rootYDoc } = binding.require();
          const watch = watchDelivery(
            engine.doc,
            docId,
            rootYDoc,
            ({ local, changed }) =>
              local &&
              [...changed.keys()].some(type => Object.is(type, target)),
            notify,
            cleanup => ({ dispose: cleanup })
          );
          return watch.dispose;
        });
        return lifetime.add(stop, kind);
      },
      async whenSynced(options: SyncedOptions = {}) {
        check('storage');
        const { id: docId, engine } = binding.require();
        await whenSynced(engine.doc, docId, options, cleanup => {
          const close = binding.closed.subscribe(() => token.dispose());
          const token = lifetime.add(() => {
            close();
            cleanup();
          }, 'event:storage.workspace.delivery');
          return token;
        });
      },
      get: (key: string) => copy(map().get(key)),
      set(key: string, value: Json) {
        map(true).set(key, copy(value));
      },
      delete: (key: string) => map(true).delete(key),
    },
    blobs: workspaceBlobs(context, openDocument),
  };
}
