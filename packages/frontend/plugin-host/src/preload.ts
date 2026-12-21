import type { Desktop } from '../types/preload';

export function pluginPreload(ipc: Desktop) {
  let claimed = false;
  return (): Desktop | undefined => {
    if (claimed) {
      return;
    }
    claimed = true;
    return { safeMode: ipc.safeMode };
  };
}
