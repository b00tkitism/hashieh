import type { IpcMainInvokeEvent } from 'electron';

import type {
  NetRequest,
  NetResponse,
  SecretRequest,
  SecretResponse,
  SignIn,
} from './preload';

export function checkPluginSafeMode(): void;
export const pluginHandlers: {
  safeMode(event: IpcMainInvokeEvent): Promise<boolean>;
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
