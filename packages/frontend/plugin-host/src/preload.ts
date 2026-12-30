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
      secrets,
      net,
      waitForCallback,
      dropCallback,
      systemShortcut,
      nativeAction,
      recordPush,
      recordSession,
    } = ipc;
    return {
      scheme,
      safeMode,
      watchPage,
      secrets,
      net,
      waitForCallback,
      dropCallback,
      systemShortcut,
      nativeAction,
      ...(recordPush ? { recordPush } : {}),
      ...(recordSession ? { recordSession } : {}),
    };
  };
}
