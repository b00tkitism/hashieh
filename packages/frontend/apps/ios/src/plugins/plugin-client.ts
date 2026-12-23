import type { bootPluginHost } from '@affine-ext/host';
import { Browser } from '@capacitor/browser';

/** What this app lends to editor plugins. */
export const pluginClient: Parameters<typeof bootPluginHost>[1] = {
  openExternal(url) {
    Browser.open({ url }).catch(console.error);
  },
};
