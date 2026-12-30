import { usePluginSettingsDialog } from '@affine/core/components/plugin-view';
import { WorkbenchService } from '@affine/core/modules/workbench';
import { MobilePluginSheet } from '@affine-ext/host';
import { useLiveData, useService } from '@toeverything/infra';

/** One button for all pages, except those that need the room. */
export const PluginSheet = () => {
  const { workbench } = useService(WorkbenchService);
  const { pathname } = useLiveData(workbench.location$);
  const openSettings = usePluginSettingsDialog();
  return (
    <MobilePluginSheet
      place={pathname}
      hidden={pathname === '/search' || pathname.startsWith('/plugin/')}
      onSettings={openSettings}
    />
  );
};
