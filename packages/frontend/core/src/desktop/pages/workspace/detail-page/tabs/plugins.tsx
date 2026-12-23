import { Scrollable } from '@affine/component';
import { usePluginSettingsDialog } from '@affine/core/components/plugin-view';
import { DocsService } from '@affine/core/modules/doc';
import {
  ViewService,
  ViewSidebarTab,
  WorkbenchService,
} from '@affine/core/modules/workbench';
import { WorkspaceService } from '@affine/core/modules/workspace';
import {
  PluginPanel,
  type PluginPanelInfo,
  usePluginDocId,
  usePluginPanels,
} from '@affine-ext/host';
import { useLiveData, useService } from '@toeverything/infra';
import { type ReactNode, useState } from 'react';

import { sidebarScrollArea } from '../detail-page.css';

/**
 * A tab for each thing that plugins show beside a note. Render it outside the
 * parts of the page that start over with each note: a plugin's view lives on
 * and gets the next note as new props.
 */
export const PluginSidebarTabs = ({
  pageId,
  canAccess,
}: {
  pageId: string;
  canAccess?: boolean;
}) => {
  const { view } = useService(ViewService);
  const panels = usePluginPanels(view);
  const docId = usePluginDocId(pageId);
  const { list } = useService(DocsService);
  const listed = useLiveData(list.doc$(pageId));
  const ready = useLiveData(list.isReady$);
  if (canAccess === false || (ready && !listed)) {
    return null;
  }
  return panels.map(({ glyph, ...panel }) => (
    <PluginTab key={panel.tab} panel={panel} icon={glyph} docId={docId} />
  ));
};

const PluginTab = ({
  panel,
  icon,
  docId,
}: {
  panel: PluginPanelInfo;
  icon: ReactNode;
  docId?: string;
}) => {
  const { view } = useService(ViewService);
  const { workbench } = useService(WorkbenchService);
  const { workspace } = useService(WorkspaceService);
  const openSettings = usePluginSettingsDialog();
  const open = useLiveData(workbench.sidebarOpen$);
  const front = useLiveData(view.activeSidebarTab$)?.id === panel.tab;
  // The sidebar shows the tabs of the pane in use only.
  const inUse = useLiveData(workbench.activeView$) === view;
  const visible = !!open && front && inUse;
  // Nobody has asked for it before the first visit, so it does not start.
  const [visited, setVisited] = useState(visible);
  if (visible && !visited) {
    setVisited(true);
  }
  const content = visited && docId && (
    <PluginPanel
      panel={panel}
      pane={view}
      workspaceId={workspace.id}
      docId={docId}
      visible={visible}
      onSettings={openSettings}
    />
  );
  return (
    <ViewSidebarTab
      tabId={panel.tab}
      title={panel.title}
      icon={icon}
      trailing
      unmountOnInactive={!panel.keepMounted}
    >
      {panel.kind === 'slot' ? (
        <Scrollable.Root className={sidebarScrollArea}>
          <Scrollable.Viewport>{content}</Scrollable.Viewport>
          <Scrollable.Scrollbar />
        </Scrollable.Root>
      ) : (
        content
      )}
    </ViewSidebarTab>
  );
};
