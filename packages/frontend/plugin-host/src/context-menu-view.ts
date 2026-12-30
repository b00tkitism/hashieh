import { I18n } from '@affine/i18n';

import { contextMenuItems } from './context-menus';
import { host, usePluginRevision } from './runtime';
import { notify } from './ui';

function useItems(input: Parameters<typeof contextMenuItems>[1]) {
  usePluginRevision();
  return (host ? contextMenuItems(host, input) : []).map(item => ({
    id: item.id,
    title: item.title,
    run: () => start(item.run),
  }));
}

function start(run: () => Promise<void>) {
  void run().catch(() => notify(I18n['com.affine.plugins.menu-failed']()));
}

export function usePluginContextActions(
  menu: 'folder' | 'tag' | 'collection' | 'sidebar',
  id: string
) {
  return useItems(
    menu === 'sidebar'
      ? {
          menu,
          section: id as 'favorites' | 'organize' | 'tags' | 'collections',
        }
      : { menu, id }
  );
}

/** The OS receives plain titles only. Retain the exact actions locally,
 * including the original account, pane and registration. */
export function pluginTabActions(
  tabId: string,
  basename: string,
  paneId: string,
  path: string
) {
  const items = host
    ? contextMenuItems(host, { menu: 'tab', tabId, basename, paneId, path })
    : [];
  let used = false;
  return {
    labels: items.map(item => item.title),
    select(index: number) {
      if (used || !Number.isInteger(index) || !items[index]) return;
      used = true;
      start(items[index].run);
    },
  };
}
