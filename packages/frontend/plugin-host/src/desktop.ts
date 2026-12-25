import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { app, type IpcMainInvokeEvent } from 'electron';

import type { NetRequest, SecretRequest, SignIn } from '../types/preload';
import { CallbackInbox } from './callbacks';
import { saveStorage, watchPageCrashes } from './desktop-crashes';
import { desktopNet } from './desktop-net';
import { desktopSecrets } from './desktop-secrets';

export { isPluginAddress } from './callbacks';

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

// Any tab can have asked, and none may be open yet, so the answers wait here.
const inbox = new CallbackInbox();

export function receivePluginCallback(address: string) {
  return inbox.receive(address);
}

export const pluginHandlers = {
  safeMode: async () => safe,
  watchPage: async ({ sender }: IpcMainInvokeEvent, page: string) =>
    watchPageCrashes(sender, page),
  saveStorage: async ({ sender }: IpcMainInvokeEvent) => saveStorage(sender),
  secrets: async (_: IpcMainInvokeEvent, request: SecretRequest) =>
    desktopSecrets(request),
  net: async ({ sender }: IpcMainInvokeEvent, request: NetRequest) =>
    desktopNet(sender, request),
  waitForCallback: async (_: IpcMainInvokeEvent, { plugin, state }: SignIn) =>
    inbox.wait(plugin, state),
  dropCallback: async (_: IpcMainInvokeEvent, { plugin, state }: SignIn) =>
    inbox.drop(plugin, state),
};
