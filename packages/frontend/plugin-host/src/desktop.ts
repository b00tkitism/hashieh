import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { app, globalShortcut, type IpcMainInvokeEvent } from 'electron';

import type {
  NativeActionOperation,
  NetRequest,
  SecretRequest,
  SignIn,
  SystemShortcutRequest,
} from '../types/preload';
import { CallbackInbox } from './callbacks';
import { DesktopActions } from './desktop-actions';
import { watchPageCrashes } from './desktop-crashes';
import { desktopNet } from './desktop-net';
import { desktopSecrets } from './desktop-secrets';
import { DesktopShortcuts } from './desktop-shortcuts';

export { isPluginAddress } from './callbacks';
export {
  desktopRecordPush,
  forgetDesktopRecordPush,
} from './desktop-record-push';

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

// Electron exposes globalShortcut only after app readiness. Route parsing
// and safe-mode startup also load this module, before a renderer exists.
let shortcuts: DesktopShortcuts | undefined;
const actions = new DesktopActions(app);
export const nativeTrayItems = () => actions.trayItems();
export const watchNativeTray = (update: () => void) =>
  actions.watchTray(update);
export const receiveNativeAction = (address: string, scheme: string) =>
  actions.receive(address, scheme);

export const pluginHandlers = {
  safeMode: async () => safe,
  watchPage: async ({ sender }: IpcMainInvokeEvent, page: string) =>
    watchPageCrashes(sender, page),
  secrets: async (_: IpcMainInvokeEvent, request: SecretRequest) =>
    desktopSecrets(request),
  net: async ({ sender }: IpcMainInvokeEvent, request: NetRequest) =>
    desktopNet(sender, request),
  waitForCallback: async (_: IpcMainInvokeEvent, { plugin, state }: SignIn) =>
    inbox.wait(plugin, state),
  dropCallback: async (_: IpcMainInvokeEvent, { plugin, state }: SignIn) =>
    inbox.drop(plugin, state),
  systemShortcut: async (
    { sender }: IpcMainInvokeEvent,
    request: SystemShortcutRequest
  ) =>
    (shortcuts ??= new DesktopShortcuts(globalShortcut)).handle(
      sender,
      request
    ),
  nativeAction: async (
    { sender }: IpcMainInvokeEvent,
    operation: NativeActionOperation
  ) => actions.handle(sender, operation),
};
