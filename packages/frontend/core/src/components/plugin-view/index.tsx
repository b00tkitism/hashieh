import { WorkspaceServerService } from '@affine/core/modules/cloud';
import { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import { resolveRouteLinkMeta } from '@affine/core/modules/navigation';
import {
  ViewIcon,
  ViewTitle,
  WorkbenchService,
} from '@affine/core/modules/workbench';
import { ViewService } from '@affine/core/modules/workbench/services/view';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { inferOpenMode } from '@affine/core/utils';
import { useI18n } from '@affine/i18n';
import {
  PluginView,
  pluginViewPath,
  readPluginViewPath,
  usePluginViewInfo,
} from '@affine-ext/host';
import { useFramework, useLiveData, useService } from '@toeverything/infra';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';

import { uncoverPage } from './uncover-page';

/** What the pages of `/plugin/:pluginId/:viewId` share on all platforms. */
export const PluginViewPage = ({
  children,
}: {
  children: (page: {
    title: string;
    icon: ReactNode;
    body: ReactNode;
  }) => ReactNode;
}) => {
  const { view } = useService(ViewService);
  const { pathname, search } = useLiveData(view.location$);
  const address = useMemo(
    () => readPluginViewPath(pathname, search),
    [pathname, search]
  );
  // The address changes a moment before this page is left. Until then the
  // plugin's view must not see parameters that belong to another page.
  const [shown, setShown] = useState(address);
  if (address && address !== shown) {
    setShown(address);
  }
  const current = address ?? shown;
  return current ? (
    <Content key={`${current.pluginId}/${current.id}`} {...current}>
      {children}
    </Content>
  ) : null;
};

const Content = ({
  pluginId,
  id,
  params,
  children,
}: NonNullable<ReturnType<typeof readPluginViewPath>> &
  Parameters<typeof PluginViewPage>[0]) => {
  const t = useI18n();
  const { view } = useService(ViewService);
  const { workspace } = useService(WorkspaceService);
  const openSettings = usePluginSettingsDialog();
  const info = usePluginViewInfo(pluginId, id);
  const [ownTitle, setOwnTitle] = useState('');
  const title = ownTitle || info.title || t['com.affine.plugins.title']();

  const setParams = useCallback(
    (params: Record<string, string>, history: 'replace' | 'push') => {
      const path = pluginViewPath(pluginId, id, params);
      const { pathname, search } = view.history.location;
      // Not after the user has gone elsewhere, and not without a change.
      const here = readPluginViewPath(pathname, search);
      if (
        here?.pluginId === pluginId &&
        here.id === id &&
        pluginViewPath(pluginId, id, here.params) !== path
      ) {
        view.history[history](path);
      }
    },
    [id, pluginId, view]
  );

  return (
    <>
      <ViewTitle title={title} />
      <ViewIcon icon="plugin" />
      {children({
        title,
        icon: info.icon,
        body: (
          <PluginView
            pluginId={pluginId}
            viewId={id}
            location="main"
            workspaceId={workspace.id}
            params={params}
            onTitle={setOwnTitle}
            onParams={setParams}
            onSettings={openSettings}
          />
        ),
      })}
    </>
  );
};

/**
 * Opens links to plugin views here, like links to notes. By themselves, the
 * links in notes, properties and chats open a browser tab, or from the desktop
 * app a browser.
 */
export const PluginViewLinks = () => {
  const { workbench } = useService(WorkbenchService);
  const { workspace } = useService(WorkspaceService);
  const framework = useFramework();
  const baseUrl = useLiveData(
    useService(WorkspaceServerService).server$
  )?.baseUrl;

  useEffect(() => {
    const find = (event: MouseEvent) => {
      const [target] = event.composedPath();
      const link =
        event.button < 2 &&
        target instanceof Element &&
        target.closest<HTMLAnchorElement>('a[target="_blank"]');
      const meta = link && resolveRouteLinkMeta(link.href, baseUrl);
      return meta &&
        meta.workspaceId === workspace.id &&
        readPluginViewPath(meta.location.pathname, meta.location.search)
        ? meta
        : undefined;
    };
    const open = (event: MouseEvent) => {
      // Code that handles the link itself, as plugins can, has said so.
      const meta = event.defaultPrevented ? undefined : find(event);
      if (!meta) {
        return;
      }
      const at = inferOpenMode(event);
      if (at !== 'new-tab' && !uncoverPage(framework)) {
        // Behind a dialog nobody would see it. The browser opens a tab.
        return;
      }
      event.preventDefault();
      workbench.open(meta.location, { at });
    };
    // Some parts of the page, such as database cells, keep clicks to themselves.
    // Then the listener that does so is the last one. Microtasks run after it,
    // before the browser follows the link.
    const watch = (event: MouseEvent) => {
      if (!find(event)) {
        return;
      }
      for (const name of [
        'stopPropagation',
        'stopImmediatePropagation',
      ] as const) {
        const stop = event[name];
        event[name] = () => {
          stop.call(event);
          queueMicrotask(() => {
            if (event.eventPhase !== Event.NONE) {
              open(event);
            }
          });
        };
      }
    };
    for (const type of ['click', 'auxclick'] as const) {
      window.addEventListener(type, watch, true);
      window.addEventListener(type, open);
    }
    return () => {
      for (const type of ['click', 'auxclick'] as const) {
        window.removeEventListener(type, watch, true);
        window.removeEventListener(type, open);
      }
    };
  }, [baseUrl, framework, workbench, workspace]);
  return null;
};

/** Opens the settings where plugins are managed. */
export const usePluginSettingsDialog = () => {
  const dialogs = useService(WorkspaceDialogService);
  return useCallback(() => {
    dialogs.open('setting', { activeTab: 'plugin:manage' });
  }, [dialogs]);
};
