import { Window } from 'happy-dom';

import { loadModule } from './load-module.mjs';

class ClipboardItem {
  constructor(data) {
    this.types = Object.keys(data);
    this.getType = async type => data[type];
  }
}

export async function uiFixture(nativeSave) {
  const window = new Window();
  const navigator = { language: 'en-US' };
  const globals = {
    window,
    navigator,
    document: window.document,
    ClipboardItem,
    Event: window.Event,
    // Real decoding is covered by files-browser.mjs.
    createImageBitmap: async image => {
      if (!(await image.text()).includes('PNG')) {
        throw new DOMException('Not a picture', 'InvalidStateError');
      }
      return { width: 1, height: 1 };
    },
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: window.matchMedia.bind(window),
  };
  const [{ Lifetime }, { ui }, { platformUI, platformFiles }] =
    await Promise.all([
      loadModule('../src/lifetime.ts'),
      loadModule('../src/ui.ts', globals, {
        '@affine/i18n': {
          I18n: new Proxy(
            { 'com.affine.plugins.close': 'Close' },
            { get: (strings, key) => () => strings[key] ?? key }
          ),
        },
      }),
      loadModule('../src/platform-ui.ts', globals),
    ]);
  const lifetime = new Lifetime();
  return {
    ...globals,
    ...platformFiles(lifetime, nativeSave),
    ui: { ...ui(lifetime), ...platformUI(lifetime) },
    lifetime,
    dispose() {
      lifetime.dispose();
      window.close();
    },
  };
}
