import type * as Y from 'yjs';

import { workspaceBlobs } from './blobs';
import type { DataContext } from './doc-handle';
import { copy, type Json } from './json';
import { Signal } from './lifetime';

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

  return {
    workspace: {
      entries: () => copy(Object.fromEntries(map())),
      onDidChange(fn: (keys: string[]) => void) {
        check('storage');
        const changes = new Signal<string[]>();
        const off = changes.subscribe(
          lifetime.timed('event:storage.workspace', fn)
        );
        let detach: (() => void) | undefined;
        const watch = () => {
          detach?.();
          if (!binding.current) {
            return;
          }
          const target = map();
          const changed = (event: Y.YMapEvent<Json>) =>
            changes.emit([...event.keysChanged]);
          target.observe(changed);
          detach = () => target.unobserve(changed);
        };
        watch();
        const open = binding.opened.subscribe(watch);
        const close = binding.closed.subscribe(() => {
          detach?.();
          detach = undefined;
        });
        return lifetime.add(() => {
          off();
          open();
          close();
          detach?.();
        }, 'event:storage.workspace');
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
