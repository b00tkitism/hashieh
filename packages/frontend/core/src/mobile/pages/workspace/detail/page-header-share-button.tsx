import { IconButton, MobileMenu } from '@affine/component';
import { useEnableCloud } from '@affine/core/components/hooks/affine/use-enable-cloud';
import { MobileActionItems } from '@affine/core/mobile/components/plugin-actions';
import { DocService } from '@affine/core/modules/doc';
import { ShareMenuContent } from '@affine/core/modules/share-menu';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import { usePluginMobileActions } from '@affine-ext/host';
import { ShareiOsIcon } from '@blocksuite/icons/rc';
import { useServices } from '@toeverything/infra';

import * as styles from './page-header-share-button.css';

export const PageHeaderShareButton = () => {
  const { workspaceService, docService } = useServices({
    WorkspaceService,
    DocService,
  });
  const workspace = workspaceService.workspace;
  const doc = docService.doc.blockSuiteDoc;
  const confirmEnableCloud = useEnableCloud();

  const t = useI18n();
  const actions = usePluginMobileActions('share', workspace.id, doc.id);
  const native = workspace.meta.flavour !== 'local';
  const label = t['com.affine.plugins.mobile-share']();
  if (!native && !actions.length) {
    return null;
  }

  return (
    <MobileMenu
      key={doc.id}
      items={
        <div
          className={styles.content}
          style={actions.length ? { overflowY: 'auto' } : undefined}
        >
          {native && (
            <ShareMenuContent
              workspaceMetadata={workspace.meta}
              currentPage={doc}
              onEnableAffineCloud={() =>
                confirmEnableCloud(workspace, {
                  openPageId: doc.id,
                })
              }
            />
          )}
          <MobileActionItems items={actions} label={label} />
        </div>
      }
    >
      <IconButton
        data-mobile-actions="share"
        data-mobile-plugin-share={actions.length ? 'true' : undefined}
        aria-label={label}
        size={24}
        style={{ padding: 10 }}
        icon={<ShareiOsIcon />}
      />
    </MobileMenu>
  );
};
