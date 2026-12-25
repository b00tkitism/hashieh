import type { Desktop, DesktopIpc } from '../types/preload';

export function pluginPreload(ipc: DesktopIpc, scheme: string) {
  let claimed = false;
  return (): Desktop | undefined => {
    if (claimed) {
      return;
    }
    claimed = true;
    const {
      safeMode,
      watchPage,
      saveStorage,
      secrets,
      net,
      waitForCallback,
      dropCallback,
    } = ipc;
    return {
      scheme,
      safeMode,
      watchPage,
      saveStorage,
      secrets,
      net,
      waitForCallback,
      dropCallback,
    };
  };
}
