import { useThemeColorV2 } from '@affine/component';
import { PluginViewPage } from '@affine/core/components/plugin-view';

import { PageHeader } from '../../components';
import { Page } from '../../components/page';

export const Component = () => {
  useThemeColorV2('layer/background/mobile/primary');
  return (
    <PluginViewPage>
      {({ title, body }) => (
        <Page header={<PageHeader back>{title}</PageHeader>}>
          <div style={{ flex: 1, minHeight: 0 }}>{body}</div>
        </Page>
      )}
    </PluginViewPage>
  );
};
