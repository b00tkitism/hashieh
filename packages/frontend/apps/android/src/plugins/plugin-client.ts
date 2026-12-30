import {
  base64ToUint8Array,
  uint8ArrayToBase64,
} from '@affine/core/modules/workspace-engine/utils/base64';
import type { bootPluginHost } from '@affine-ext/host';
import { registerPlugin } from '@capacitor/core';
import { InAppBrowser } from '@capgo/inappbrowser';

type NativeClient = NonNullable<Parameters<typeof bootPluginHost>[1]>;
type SecretRequest = Parameters<NonNullable<NativeClient['secrets']>>[0];
type NetRequest = Parameters<NonNullable<NativeClient['net']>>[0];
type NetAnswer = {
  status?: number;
  statusText?: string;
  headers?: [string, string][];
  data?: string;
};
type SecretAnswer = { value?: string; keys?: string[] };

const PluginSecrets =
  registerPlugin<
    Record<
      Exclude<SecretRequest['type'], 'encrypted'>,
      (request: SecretRequest) => Promise<SecretAnswer>
    >
  >('PluginSecrets');

const PluginHttp =
  registerPlugin<
    Record<
      NetRequest['type'],
      (request: object) => Promise<NetAnswer | undefined>
    >
  >('PluginHttp');

const PluginActions = registerPlugin<{
  action: NonNullable<NativeClient['nativeActions']>;
}>('PluginActions');
const PluginRecordPush = registerPlugin<{
  request: NonNullable<NativeClient['recordPush']>;
  session: NonNullable<NativeClient['recordSession']>;
}>('PluginRecordPush');

/** What this app lends to editor plugins. */
export const pluginClient: NativeClient = {
  nativeActions: operation => PluginActions.action(operation),
  recordPush: operation => PluginRecordPush.request(operation),
  recordSession: request => PluginRecordPush.session(request),
  async secrets(request) {
    if (request.type === 'encrypted') {
      // Every supported Android version has a Keystore.
      return { ok: true, encrypted: true };
    }
    try {
      const { value, keys } = await PluginSecrets[request.type](request);
      return { ok: true, value, keys };
    } catch {
      return { ok: false, code: 'unavailable' };
    }
  },
  async net(request) {
    try {
      const answer = await PluginHttp[request.type](
        request.type === 'write'
          ? { ...request, data: await uint8ArrayToBase64(request.data) }
          : request
      );
      return {
        ok: true,
        ...answer,
        data: answer?.data ? base64ToUint8Array(answer.data) : undefined,
      };
    } catch (error) {
      const { code, message } = error as { code?: string; message?: string };
      return {
        ok: false,
        code: code === 'invalid' || code === 'timeout' ? code : 'unavailable',
        message: message ?? 'The request failed',
      };
    }
  },
  openExternal(url) {
    InAppBrowser.open({ url }).catch(console.error);
  },
};
