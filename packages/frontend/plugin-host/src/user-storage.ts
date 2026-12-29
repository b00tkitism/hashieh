import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import type { Json } from './json';
import { type Place, syncedStorage } from './synced-storage';

/**
 * The app's own settings lie beside a plugin's map. It takes every map in this
 * document for a row and looks at fields such as `key`, so the names of a
 * plugin's keys must not be mistaken for them.
 */
export const userPrefix = 'data:';
export const userMap = (plugin: string) => 'plugin:' + plugin;

/** Values that sync for one account. Nobody else in the workspace has them. */
export function userStorage(context: DataContext) {
  const { binding, id } = context;
  const data = () => {
    const { workspace } = binding;
    return workspace && !workspace.openOptions?.isSharedMode
      ? binding.userData?.(workspace)
      : undefined;
  };
  const current = (): Place | undefined => {
    const doc = data()?.current();
    return doc && { doc, docId: doc.guid, map: doc.getMap<Json>(userMap(id)) };
  };
  return syncedStorage(context, {
    name: 'storage.user',
    prefix: userPrefix,
    // Also for members who can only read: these values are their own.
    open() {
      const { openOptions } = binding.require();
      const place = current();
      if (!place) {
        throw new PluginError(
          'unavailable',
          openOptions?.isSharedMode
            ? 'Published pages have no data of a user'
            : 'Sign in to use data of the user'
        );
      }
      return place;
    },
    current,
    watch(changed) {
      let unwatch: (() => void) | undefined;
      const restart = () => {
        unwatch?.();
        unwatch = data()?.onDidChange(changed);
        changed();
      };
      const stops = [
        binding.opened.subscribe(restart),
        binding.closed.subscribe(restart),
      ];
      unwatch = data()?.onDidChange(changed);
      return () => {
        stops.forEach(stop => stop());
        unwatch?.();
      };
    },
  });
}
