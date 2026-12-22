import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { app } from 'electron';

let safe = process.argv.includes('--disable-plugins');

export function checkPluginSafeMode() {
  if (safe) {
    return;
  }
  const resources = app.isPackaged
    ? process.resourcesPath
    : join(app.getAppPath(), 'dist');
  const helper =
    process.platform === 'win32' ? 'plugin-shift.exe' : 'plugin-shift';
  const state = spawnSync(join(resources, helper), [], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 500,
    killSignal: 'SIGKILL',
  });
  safe = state.status === 0 && state.stdout?.trim() === 'shift';
}

export const pluginHandlers = {
  safeMode: async () => safe,
};
