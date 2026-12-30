import type { UnsavedWork } from './unsaved-work';

/** What the plugin settings showed when they had the app loaded again. */
export type SettingsView = { installing?: boolean; expanded?: string };

const key = 'affine:plugin-settings';
let returning: SettingsView | undefined;

/** Load the app again and come back to the plugin settings as they are now. */
export async function reloadSettings(
  work: Pick<UnsavedWork, 'reload'>,
  view: SettingsView
) {
  // Only this tab comes back, and only from this reload.
  const forget = () => sessionStorage.removeItem(key);
  try {
    sessionStorage.setItem(key, JSON.stringify(view));
  } catch (error) {
    console.warn(error);
  }
  const reloads = await work.reload().catch(error => {
    forget();
    throw error;
  });
  if (!reloads) {
    forget();
  }
}

/** Whether to show the plugin settings, because the user was there. */
export function comesFromSettings() {
  try {
    const saved = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    returning = saved ? (JSON.parse(saved) as SettingsView) : undefined;
  } catch {
    returning = undefined;
  }
  return !!returning;
}

/** What to show in them at first. */
export function lastSettingsView(): SettingsView {
  const view = returning;
  // The next time, the user opens them.
  setTimeout(() => (returning = undefined));
  return view ?? {};
}
