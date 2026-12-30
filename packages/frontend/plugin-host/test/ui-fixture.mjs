import { readFileSync } from 'node:fs';

import { Window } from 'happy-dom';

import { loadModule } from './load-module.mjs';

class ClipboardItem {
  constructor(data) {
    this.types = Object.keys(data);
    this.getType = async type => data[type];
  }
}

const english = JSON.parse(
  readFileSync(new URL('../../i18n/src/resources/en.json', import.meta.url))
);

/** The English texts of the app, filled in as i18next does. */
export const i18n = {
  I18n: new Proxy(english, {
    get:
      (strings, key) =>
      (values = {}) =>
        (strings[key] ?? key).replaceAll(
          /\{\{(\w+)\}\}/g,
          (_, name) => values[name]
        ),
  }),
};

export async function uiFixture(nativeSave, drafts) {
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
    Node: window.Node,
    Element: window.Element,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: window.matchMedia.bind(window),
  };
  const [{ Lifetime }, { ui }, { platformUI, platformFiles }] =
    await Promise.all([
      loadModule('../src/lifetime.ts'),
      loadModule('../src/ui.ts', globals, { '@affine/i18n': i18n }),
      loadModule('../src/platform-ui.ts', globals, { '@affine/i18n': i18n }),
    ]);
  const lifetime = new Lifetime();
  return {
    ...globals,
    ...platformFiles(lifetime, nativeSave),
    ui: {
      ...ui(lifetime, undefined, undefined, drafts),
      ...platformUI(lifetime),
    },
    lifetime,
    dispose() {
      lifetime.dispose();
      window.close();
    },
  };
}
