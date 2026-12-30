import { PluginViewPage } from '@affine/core/components/plugin-view';
import { Header } from '@affine/core/components/pure/header';
import { ViewBody, ViewHeader } from '@affine/core/modules/workbench';

import { AllDocSidebarTabs } from '../layouts/all-doc-sidebar-tabs';
import * as styles from './plugin-view.css';

export const Component = () => (
  <>
    <PluginViewPage>
      {({ title, icon, body }) => (
        <>
          <ViewHeader>
            <Header
              left={
                <div className={styles.title}>
                  <span className={styles.icon}>{icon}</span>
                  <span className={styles.name}>{title}</span>
                </div>
              }
            />
          </ViewHeader>
          <ViewBody>
            <div className={styles.body}>{body}</div>
          </ViewBody>
        </>
      )}
    </PluginViewPage>
    <AllDocSidebarTabs />
  </>
);
