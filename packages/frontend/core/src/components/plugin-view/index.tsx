import { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import { ViewIcon, ViewTitle } from '@affine/core/modules/workbench';
import { ViewService } from '@affine/core/modules/workbench/services/view';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import {
  PluginView,
  pluginViewPath,
  readPluginViewPath,
  usePluginViewInfo,
} from '@affine-ext/host';
import { useLiveData, useService } from '@toeverything/infra';
import { type ReactNode, useCallback, useMemo, useState } from 'react';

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

/** Opens the settings where plugins are managed. */
export const usePluginSettingsDialog = () => {
  const dialogs = useService(WorkspaceDialogService);
  return useCallback(() => {
    dialogs.open('setting', { activeTab: 'plugin:manage' });
  }, [dialogs]);
};
