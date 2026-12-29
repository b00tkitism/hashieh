import en from '../../../i18n/src/resources/en.json';
import fa from '../../../i18n/src/resources/fa.json';

let texts = en;
const changed = new Set();
/** The texts can arrive after the first plugins, as in the app. */
export function speak(language) {
  texts = { en, fa }[language];
  changed.forEach(run => run());
}

/** The texts themselves, without the language loader of the app. */
export const I18n = new Proxy(
  { on: (_, run) => changed.add(run) },
  {
    get: (known, key) =>
      known[key] ??
      (values => {
        if (!(key in texts)) {
          throw new Error(`Missing text: ${String(key)}`);
        }
        return texts[key].replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
      }),
  }
);
export const useI18n = () => I18n;
