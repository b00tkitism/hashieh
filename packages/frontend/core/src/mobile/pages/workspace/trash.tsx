import { useThemeColorV2 } from '@affine/component';
import { TrashPage } from '@affine/core/desktop/pages/workspace/trash-page';
import { ViewService } from '@affine/core/modules/workbench';
import {
  ViewBodyTarget,
  ViewIslandRegistryProvider,
} from '@affine/core/modules/workbench/view/view-islands';
import { useI18n } from '@affine/i18n';
import { useService } from '@toeverything/infra';

import { PageHeader } from '../../components';
import { Page } from '../../components/page';

export const Component = () => {
  useThemeColorV2('layer/background/mobile/primary');
  const t = useI18n();
  const { view } = useService(ViewService);
  return (
    <ViewIslandRegistryProvider>
      <Page
        header={
          <PageHeader back>
            {t['com.affine.workspaceSubPath.trash']()}
          </PageHeader>
        }
      >
        <ViewBodyTarget viewId={view.id} style={{ flex: 1, minHeight: 0 }} />
        <TrashPage />
      </Page>
    </ViewIslandRegistryProvider>
  );
};
