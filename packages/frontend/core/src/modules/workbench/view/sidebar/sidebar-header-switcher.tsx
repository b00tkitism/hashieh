import { RadioGroup } from '@affine/component';
import { LiveData, useLiveData, useService } from '@toeverything/infra';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { ViewService } from '../../services/view';
import { ViewSidebarTabIconTarget } from '../view-islands';
import * as styles from './sidebar-header-switcher.css';

// provide a switcher for active extensions
// will be used in global top header (MacOS) or sidebar (Windows)
export const SidebarHeaderSwitcher = () => {
  const view = useService(ViewService).view;
  const tabs = useLiveData(
    useMemo(
      () =>
        LiveData.computed(get =>
          get(view.sidebarTabs$).map(tab => ({
            id: tab.id,
            title: get(tab.title$),
          }))
        ),
      [view]
    )
  );
  const activeTab = useLiveData(view.activeSidebarTab$);

  const tabItems = tabs.map(tab => ({
    value: tab.id,
    label: (
      <ViewSidebarTabIconTarget
        className={styles.iconContainer}
        viewId={view.id}
        tabId={tab.id}
      />
    ),
    testId: `sidebar-tab-${tab.id}`,
    attrs: { title: tab.title, 'aria-label': tab.title },
    style: { padding: 0, fontSize: 20, width: 24 },
  }));

  const handleActiveTabChange = useCallback(
    (tabId: string) => {
      view.activeSidebarTab(tabId);
    },
    [view]
  );

  // Plugins can add more tabs than fit. Keep the chosen one in sight, and let
  // a mouse wheel scroll the row sideways.
  const scroller = useRef<HTMLDivElement>(null);
  const activeId = activeTab?.id;
  useEffect(() => {
    scroller.current
      ?.querySelector('[role="radio"][aria-checked="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId, tabItems.length]);
  const handleWheel = useCallback((event: React.WheelEvent) => {
    if (!event.deltaX) {
      event.currentTarget.scrollLeft += event.deltaY;
    }
  }, []);

  return tabItems.length ? (
    <div ref={scroller} className={styles.scroller} onWheel={handleWheel}>
      <RadioGroup
        iconMode
        className={styles.tabs}
        borderRadius={8}
        itemHeight={24}
        padding={4}
        gap={8}
        items={tabItems}
        value={activeId}
        onChange={handleActiveTabChange}
      />
    </div>
  ) : null;
};
