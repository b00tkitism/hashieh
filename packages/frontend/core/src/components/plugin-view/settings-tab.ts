import type { SettingTab } from '@affine/core/modules/dialogs/constant';
import { usePluginSettingsTabs } from '@affine-ext/host';

/** Modal state or a link can outlive a deployment change or a section's grant.
 * An unavailable target falls back to the platform's normal settings page. */
export function useAvailableSettingTab(
  tab?: SettingTab
): SettingTab | undefined {
  const tabs = usePluginSettingsTabs();
  if (!tab?.startsWith('plugin:')) return tab;
  if (!BUILD_CONFIG.enablePlugins) return undefined;
  if (!BUILD_CONFIG.deploymentPlugins) return tab;
  return tab.startsWith('plugin:section:') &&
    tabs.some(item => item.key === tab)
    ? tab
    : undefined;
}
