import texts from '../../../i18n/src/resources/en.json';

/** The English texts, without the language loader of the app. */
export const I18n = new Proxy(
  {},
  {
    get: (_, key) => values => {
      if (!(key in texts)) {
        throw new Error(`Missing text: ${String(key)}`);
      }
      return texts[key].replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
    },
  }
);
export const useI18n = () => I18n;
