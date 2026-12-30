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

import { blockViewNavigation } from '../../modules/workbench/view/leave-guard';
import { uncoverPage } from './uncover-page';

/** What the pages of `/plugin/:pluginId/:viewId/*` share on all platforms. */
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
  const t = useI18n();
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
  if (!address && pathname.startsWith('/plugin/')) {
    const title = t['com.affine.notFoundPage.title']();
    return (
      <>
        <ViewTitle title={title} />
        {children({
          title,
          icon: null,
          body: <p role="alert">{t['404.hint']()}</p>,
        })}
      </>
    );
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
  path,
  children,
}: NonNullable<ReturnType<typeof readPluginViewPath>> &
  Parameters<typeof PluginViewPage>[0]) => {
  const t = useI18n();
  const { view } = useService(ViewService);
  const { workspace } = useService(WorkspaceService);
  const openSettings = usePluginSettingsDialog();
  const info = usePluginViewInfo(pluginId, id);
  const route = path.join('/');
  const [ownTitle, setOwnTitle] = useState({ route, title: '' });
  // Back can revisit an address after access to its old resource has gone.
  // Retain a title through filter changes only, never on a new path.
  if (ownTitle.route !== route) setOwnTitle({ route, title: '' });
  const title = ownTitle.title || info.title || t['com.affine.plugins.title']();

  const setParams = useCallback(
    (
      params: Record<string, string>,
      history: 'replace' | 'push',
      path?: string[]
    ) => {
      const { pathname, search } = view.history.location;
      // Not after the user has gone elsewhere, and not without a change.
      const here = readPluginViewPath(pathname, search);
      if (here?.pluginId !== pluginId || here.id !== id) return;
      const next = pluginViewPath(pluginId, id, params, path ?? here.path);
      if (pluginViewPath(pluginId, id, here.params, here.path) !== next) {
        view.history[history](next);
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
            path={path}
            block={approve => blockViewNavigation(view.history, approve)}
            onTitle={title => setOwnTitle({ route, title })}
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
    // The last listener decides, because each one can call preventDefault. That
    // is the last one of the window, or of the element where the event stops:
    // some parts of the page, such as database cells, keep clicks to themselves.
    // Listeners added now come after all others there.
    const watch = (event: MouseEvent) => {
      if (!find(event)) {
        return;
      }
      const added = new AbortController();
      const { signal } = added;
      const last = (current: Event) => {
        if (
          current === event &&
          (event.cancelBubble ||
            (event.currentTarget === window &&
              event.eventPhase === Event.BUBBLING_PHASE))
        ) {
          open(event);
        }
      };
      for (const target of event.composedPath()) {
        target.addEventListener(event.type, last, { signal });
        target.addEventListener(event.type, last, { signal, capture: true });
      }
      // The browser follows the link before it runs the next task.
      setTimeout(() => added.abort());
      // Nothing runs after this call but the rest of its listener. Microtasks
      // follow that one, before the browser follows the link.
      const stop = event.stopImmediatePropagation;
      event.stopImmediatePropagation = () => {
        stop.call(event);
        queueMicrotask(() => {
          if (event.eventPhase !== Event.NONE) {
            open(event);
          }
        });
      };
    };
    for (const type of ['click', 'auxclick'] as const) {
      window.addEventListener(type, watch, true);
    }
    return () => {
      for (const type of ['click', 'auxclick'] as const) {
        window.removeEventListener(type, watch, true);
      }
    };
  }, [baseUrl, framework, workbench, workspace]);
  return null;
};

/** Opens the settings where plugins are managed. */
export const usePluginSettingsDialog = () => {
  const dialogs = useService(WorkspaceDialogService);
  const open = useCallback(() => {
    dialogs.open('setting', { activeTab: 'plugin:manage' });
  }, [dialogs]);
  return BUILD_CONFIG.enablePlugins && !BUILD_CONFIG.deploymentPlugins
    ? open
    : undefined;
};
