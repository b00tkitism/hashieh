import type { bootPluginHost } from '@affine-ext/host';
import { registerPlugin } from '@capacitor/core';
import { InAppBrowser } from '@capgo/inappbrowser';

type NativeClient = NonNullable<Parameters<typeof bootPluginHost>[1]>;
type SecretRequest = Parameters<NonNullable<NativeClient['secrets']>>[0];
type SecretAnswer = { value?: string; keys?: string[] };

const PluginSecrets =
  registerPlugin<
    Record<
      Exclude<SecretRequest['type'], 'encrypted'>,
      (request: SecretRequest) => Promise<SecretAnswer>
    >
  >('PluginSecrets');

/** What this app lends to editor plugins. */
export const pluginClient: NativeClient = {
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
  openExternal(url) {
    InAppBrowser.open({ url }).catch(console.error);
  },
};
