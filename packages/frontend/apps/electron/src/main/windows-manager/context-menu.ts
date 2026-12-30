import { Menu } from 'electron';

import { logger } from '../logger';
import {
  addTab,
  closeTab,
  reloadView,
  type TabAction,
  WebContentViewsManager,
} from './tab-views';

export type TabMenuOptions = { paneId: string; labels: string[] };
type MenuChoice =
  | TabAction
  | { type: 'extension-choice'; index: number }
  | null;

export const showTabContextMenu = async (
  tabId: string,
  viewIndex: number,
  options?: TabMenuOptions,
  current: () => boolean = () => false
): Promise<MenuChoice> => {
  const workbenches = WebContentViewsManager.instance.tabViewsMeta.workbenches;
  const tabMeta = workbenches.find(w => w.id === tabId);
  if (!tabMeta) {
    return null;
  }

  const { resolve, promise } = Promise.withResolvers<MenuChoice>();

  const template: Parameters<typeof Menu.buildFromTemplate>[0] = [
    tabMeta.pinned
      ? {
          label: 'Unpin tab',
          click: () => {
            WebContentViewsManager.instance.pinTab(tabId, false);
          },
        }
      : {
          label: 'Pin tab',
          click: () => {
            WebContentViewsManager.instance.pinTab(tabId, true);
          },
        },
    {
      label: 'Refresh tab',
      click: () => {
        reloadView().catch(err => logger.error(err));
      },
    },
    {
      label: 'Duplicate tab',
      click: () => {
        addTab({
          basename: tabMeta.basename,
          view: tabMeta.views,
          show: false,
        }).catch(err => logger.error(err));
      },
    },

    { type: 'separator' },

    tabMeta.views.length > 1
      ? {
          label: 'Separate tabs',
          click: () => {
            WebContentViewsManager.instance.separateView(tabId, viewIndex);
          },
        }
      : {
          label: 'Open in split view',
          click: () => {
            WebContentViewsManager.instance.openInSplitView({ tabId });
          },
        },

    ...(workbenches.length > 1
      ? ([
          { type: 'separator' },
          {
            label: 'Close tab',
            click: () => {
              closeTab(tabId).catch(err => logger.error(err));
            },
          },
          {
            label: 'Close other tabs',
            click: () => {
              const tabsToRetain =
                WebContentViewsManager.instance.tabViewsMeta.workbenches.filter(
                  w => w.id === tabId || w.pinned
                );

              WebContentViewsManager.instance.patchTabViewsMeta({
                workbenches: tabsToRetain,
                activeWorkbenchId: tabId,
              });
            },
          },
        ] as const)
      : []),
  ];
  if (
    options &&
    current() &&
    tabMeta.views[viewIndex]?.id === options.paneId &&
    tabMeta.basename.startsWith('/workspace/') &&
    WebContentViewsManager.instance.activeWorkbenchMeta?.basename ===
      tabMeta.basename &&
    Array.isArray(options.labels) &&
    options.labels.length > 0 &&
    options.labels.length <= 64 &&
    options.labels.every(
      label =>
        typeof label === 'string' &&
        label.length > 0 &&
        label.length <= 384 &&
        !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
          label
        )
    )
  ) {
    const before = JSON.stringify(tabMeta);
    template.push({ type: 'separator' });
    options.labels.forEach((title, index) => {
      template.push({
        label: title.replaceAll('&', '&&'),
        click: () => {
          const manager = WebContentViewsManager.instance;
          if (
            !current() ||
            manager.activeWorkbenchMeta?.basename !== tabMeta.basename ||
            JSON.stringify(
              manager.tabViewsMeta.workbenches.find(w => w.id === tabId)
            ) !== before
          )
            return resolve(null);
          resolve({ type: 'extension-choice', index });
        },
      });
    });
  }
  const menu = Menu.buildFromTemplate(template);
  menu.popup();
  let unsub: (() => void) | undefined;
  const subscription = WebContentViewsManager.instance.tabAction$.subscribe(
    action => {
      resolve(action);
      unsub?.();
    }
  );
  menu.on('menu-will-close', () => {
    setTimeout(() => {
      resolve(null);
      unsub?.();
    });
  });
  unsub = () => {
    subscription.unsubscribe();
  };
  return promise;
};
