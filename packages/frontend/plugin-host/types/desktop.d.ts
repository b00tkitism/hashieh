import type { IpcMainInvokeEvent } from 'electron';

import type {
  NativeActionOperation,
  NativeActionResponse,
  NetRequest,
  NetResponse,
  RecordPushRequest,
  RecordPushResponse,
  SecretRequest,
  SecretResponse,
  SignIn,
  PageCrashes,
  SystemShortcutRequest,
  SystemShortcutReply,
} from './preload';

export function checkPluginSafeMode(): void;
export function desktopRecordPush(
  authorize: (origin: string) => Promise<string | null>
): (
  event: IpcMainInvokeEvent,
  input: RecordPushRequest
) => Promise<RecordPushResponse>;
export function forgetDesktopRecordPush(endpoint: string): Promise<void>;
export function watchNativeTray(update: () => void): () => void;
export function nativeTrayItems(): Array<{ label: string; click: () => void }>;
export function receiveNativeAction(address: string, scheme: string): boolean;
export const pluginHandlers: {
  nativeAction(
    event: IpcMainInvokeEvent,
    operation: NativeActionOperation
  ): Promise<NativeActionResponse>;
  safeMode(event: IpcMainInvokeEvent): Promise<boolean>;
  watchPage(event: IpcMainInvokeEvent, page: string): Promise<PageCrashes>;
  systemShortcut(
    event: IpcMainInvokeEvent,
    request: SystemShortcutRequest
  ): Promise<SystemShortcutReply>;
  secrets(
    event: IpcMainInvokeEvent,
    request: SecretRequest
  ): Promise<SecretResponse>;
  net(event: IpcMainInvokeEvent, request: NetRequest): Promise<NetResponse>;
  waitForCallback(
    event: IpcMainInvokeEvent,
    signIn: SignIn
  ): Promise<string | undefined>;
  dropCallback(event: IpcMainInvokeEvent, signIn: SignIn): Promise<void>;
};
/** Whether the app was opened with an address that belongs to a plugin. */
export function isPluginAddress(address: string): boolean;
/** Keep a provider's answer for the sign-in that asked for it. */
export function receivePluginCallback(address: string): boolean;
