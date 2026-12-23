import type { SettingTab } from '@affine/core/modules/dialogs/constant';
import type { ReactElement } from 'react';

export interface SettingState {
  activeTab: SettingTab;
  scrollAnchor?: string;
}

export interface SettingSidebarItem {
  key: SettingTab;
  title: string;
  icon: ReactElement;
  testId: string;
  beta?: boolean;
  /** Short text after the title, with a longer one for screen readers. */
  badge?: { text: string; label: string };
}
