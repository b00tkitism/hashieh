// Translations of plugins: the JSON files that a manifest lists in `locales`.
// ctx.i18n.t reads them, and so does every "%key%" in the manifest and in the
// settings schema. Their text is shown as text, never as HTML, and none of it
// reaches the sentences in which the host asks for consent, beyond the names
// that the manifest always had.
import { invoke, type Lifetime, Signal } from './lifetime';
import type { Manifest } from './manifest';
import { logError } from './plugin-errors';

const maxMessages = 5000;
const maxLength = 4000;
const reference = /^%([\w.-]+)%$/;
/** Characters that reorder what follows them, which could imitate the host. */
const reorder = /[\u202a-\u202e\u2066-\u2069]/g;

/** The app's language. English where there is no page, as in tests. */
export const currentLanguage = () =>
  (typeof document === 'undefined' ? '' : document.documentElement?.lang) ||
  (typeof navigator === 'undefined' ? '' : navigator.language) ||
  'en';

/** The messages of one file: an object of strings. */
export function parseMessages(text: string): ReadonlyMap<string, string> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a JSON object of strings');
  }
  return new Map(
    Object.entries(value)
      .filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
      .slice(0, maxMessages)
      .map(([key, message]) => [key, message.slice(0, maxLength)])
  );
}

/**
 * The parts of a tag. Chinese is written in two ways, which the region decides
 * where a tag names no script.
 */
function subtags(tag: string) {
  const parts = tag.toLowerCase().split('-');
  if (parts[0] === 'zh' && parts[1] !== 'hans' && parts[1] !== 'hant') {
    parts.splice(1, 0, /^(tw|hk|mo)$/.test(parts[1]) ? 'hant' : 'hans');
  }
  return parts;
}

/** The listed language tag that suits the user's language best. */
export function matchLocale(available: readonly string[], language: string) {
  // A listed "zh" names no script, and so suits both.
  const byName = new Map(
    available.map(tag => {
      const name = tag.toLowerCase();
      return [name === 'zh' ? name : subtags(name).join('-'), tag];
    })
  );
  const parts = subtags(language);
  const chinese = parts[0] === 'zh';
  if (language.toLowerCase() === 'zh' && byName.has('zh')) {
    return byName.get('zh');
  }
  // A plain "zh" comes after every tag that names the script.
  for (let length = parts.length; length > (chinese ? 1 : 0); length--) {
    const found = byName.get(parts.slice(0, length).join('-'));
    if (found) {
      return found;
    }
  }
  // "pt" suits "pt-BR" better than another language does. Not across the two
  // Chinese scripts.
  const script = chinese ? 2 : 1;
  const wanted = parts.slice(0, script).join('-');
  return (
    available.find(
      tag =>
        !(chinese && tag.toLowerCase() === 'zh') &&
        subtags(tag).slice(0, script).join('-') === wanted
    ) ?? (chinese ? byName.get('zh') : undefined)
  );
}

/** The texts of one revision of a plugin, in the language in use. */
export class Translations {
  /** The language that was asked for, whether or not there are texts in it. */
  language = currentLanguage();
  private chosen?: string;
  private readonly loaded = new Map<string, ReadonlyMap<string, string>>();
  /** Reads under way, which every caller waits for. */
  private readonly pending = new Map<string, Promise<void>>();
  private readonly changes = new Signal<void>();
  private shown?: string;
  /** How many languages had texts when the listeners were last called. */
  private told = 0;

  constructor(
    /** Files by language tag. The first is the fallback. */
    private readonly files: Readonly<Record<string, string>> = {},
    private readonly read: (path: string) => Promise<string> = () =>
      Promise.reject(new Error('No files'))
  ) {}

  private load(tag: string) {
    let job = this.pending.get(tag);
    if (!job) {
      job = Promise.resolve()
        .then(() => this.read(this.files[tag]))
        .then(text => void this.loaded.set(tag, parseMessages(text)))
        .catch(error =>
          logError(`Cannot read the translations in ${this.files[tag]}`, error)
        )
        .finally(() => this.pending.delete(tag));
      this.pending.set(tag, job);
    }
    return job;
  }

  /**
   * Read the texts of a language. Listeners hear of its own texts as soon as
   * they are read. Resolves once the fallback is read too, to whether the texts
   * changed.
   */
  async use(language: string) {
    this.language = language;
    const tags = Object.keys(this.files);
    const chosen = matchLocale(tags, language);
    const before = this.loaded.size;
    const shown = this.shown;
    const read = (tag: string | undefined) =>
      tag === undefined || this.loaded.has(tag) ? undefined : this.load(tag);
    const fallback = read(tags[0]);
    // A slow fallback must not hold back the texts of the language itself.
    await read(chosen);
    if (chosen !== undefined && this.loaded.has(chosen)) {
      this.show(language, chosen);
    }
    await fallback;
    this.show(language, chosen);
    // A later change of language has taken over.
    if (this.language !== language) {
      return false;
    }
    const switched = shown !== undefined && shown !== this.shown;
    return switched || this.loaded.size > before;
  }

  /** Use the texts that are read, unless the language has changed again. */
  private show(language: string, chosen: string | undefined) {
    if (this.language !== language) {
      return;
    }
    this.chosen = chosen;
    const shown = language + '\n' + chosen;
    const switched = this.shown !== undefined && this.shown !== shown;
    const arrived = this.loaded.size > this.told;
    this.shown = shown;
    this.told = this.loaded.size;
    if (switched || arrived) {
      this.changes.emit();
    }
  }

  private message(key: string) {
    const fallback = Object.keys(this.files)[0];
    return (
      (this.chosen && this.loaded.get(this.chosen)?.get(key)) ||
      this.loaded.get(fallback)?.get(key)
    );
  }

  t(key: string, params?: Readonly<Record<string, string | number>>) {
    return (this.message(key) ?? key).replaceAll(
      /\{\{\s*([\w.-]+)\s*\}\}/g,
      (all, name: string) =>
        params && Object.hasOwn(params, name) ? String(params[name]) : all
    );
  }

  /** The text for "%key%". Any other value, and an unknown key, stay. */
  resolve(value: string) {
    const key = reference.exec(value)?.[1];
    return key === undefined ? value : (this.message(key) ?? value);
  }

  onDidChange(listener: () => void) {
    const stop = this.changes.subscribe(() => listener());
    return { dispose: () => void stop() };
  }
}

/** `ctx.i18n` */
export function i18nAPI(translations: Translations, lifetime: Lifetime) {
  return Object.freeze({
    get locale() {
      return translations.language;
    },
    t: (key: string, params?: Readonly<Record<string, string | number>>) =>
      translations.t(key, params),
    onDidChange(callback: () => void) {
      const notify = lifetime.timed('event:i18n', callback);
      const subscription = translations.onDidChange(() =>
        invoke(notify, 'Language listener failed')
      );
      return lifetime.add(subscription.dispose, 'event:i18n');
    },
  });
}

/** A translation as it may be shown where the manifest's own text would be. */
function shown(
  translations: Translations,
  value: string,
  length: number,
  lines = false
) {
  const text = translations
    .resolve(value)
    .replaceAll(reorder, '')
    .replaceAll(lines ? /(?!\n)\p{Cc}/gu : /[\p{Cc}\u2028\u2029]/gu, ' ')
    .slice(0, length);
  return text.trim() ? text : value;
}

/** Let a field of the manifest follow the language, if it names a key. */
function follow(
  object: object | undefined,
  name: string,
  translations: Translations,
  length: number,
  lines?: boolean
) {
  const value = object && (object as Record<string, unknown>)[name];
  if (typeof value === 'string' && reference.test(value)) {
    Object.defineProperty(object, name, {
      configurable: true,
      enumerable: true,
      get: () => shown(translations, value, length, lines),
    });
  }
}

/**
 * Make the texts of a parsed manifest that are "%key%" read as the translation
 * in the language in use, each time they are read. Changes and returns the
 * manifest, so parse a new one for this. Descriptions of AI tools are for the
 * model and stay as written.
 */
export function localise(manifest: Manifest, translations?: Translations) {
  if (!translations) {
    return manifest;
  }
  follow(manifest, 'name', translations, 200);
  follow(manifest, 'description', translations, 400, true);
  follow(manifest, 'changelog', translations, 2000, true);
  if (Array.isArray(manifest.changelog)) {
    for (const change of manifest.changelog) {
      follow(change, 'notes', translations, 2000, true);
    }
  }
  const { commands, slots, views } = manifest.contributes;
  for (const command of commands) {
    follow(command, 'title', translations, 200);
    follow(command.editor, 'title', translations, 200);
    follow(command.editor, 'description', translations, 400);
    const aliases = command.editor?.aliases;
    if (command.editor && aliases?.some(alias => reference.test(alias))) {
      Object.defineProperty(command.editor, 'aliases', {
        configurable: true,
        enumerable: true,
        get: () => aliases.map(alias => shown(translations, alias, 200)),
      });
    }
  }
  for (const item of [...slots, ...views]) {
    follow(item, 'title', translations, 200);
  }
  return manifest;
}

/**
 * A copy of a settings schema whose titles, descriptions and names of choices
 * are in the language in use. Values and defaults stay as they are.
 */
export function localiseSchema<T>(schema: T, translations?: Translations): T {
  if (!translations) {
    return schema;
  }
  const text = (value: unknown, lines?: boolean) =>
    typeof value === 'string' ? shown(translations, value, 2000, lines) : value;
  // Under these, the keys are names that the author chose, not keywords.
  const names = new Set([
    'properties',
    'patternProperties',
    '$defs',
    'definitions',
    'dependentSchemas',
    'dependencies',
  ]);
  const copy = (value: unknown, depth: number): unknown => {
    if (!value || typeof value !== 'object' || depth > 32) {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(item => copy(item, depth + 1));
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => {
        if (key === 'title') {
          return [key, text(child) ?? child];
        }
        if (key === 'description') {
          return [key, text(child, true) ?? child];
        }
        if (key === 'enumNames' && Array.isArray(child)) {
          return [key, child.map(name => text(name))];
        }
        // These hold values that the plugin stores, not texts.
        if (['default', 'enum', 'const', 'examples'].includes(key)) {
          return [key, child];
        }
        if (names.has(key) && child && typeof child === 'object') {
          const entries = Object.entries(child).map(
            ([name, schema]) => [name, copy(schema, depth + 2)] as const
          );
          return [key, Object.fromEntries(entries)];
        }
        return [key, copy(child, depth + 1)];
      })
    );
  };
  return copy(schema, 0) as T;
}

/**
 * Read the texts again when the user's language changes, and report when some
 * changed. For the host, which lives as long as the page.
 */
export function followLanguage(
  all: () => Iterable<Translations | undefined>,
  changed: () => void
) {
  if (
    typeof document === 'undefined' ||
    !document.documentElement ||
    typeof MutationObserver !== 'function'
  ) {
    return;
  }
  const followed = new WeakSet<Translations>();
  const change = () => {
    const language = currentLanguage();
    // One by one, so that a slow file of one plugin holds back no other.
    for (const translations of all()) {
      if (!translations) {
        continue;
      }
      // Each arrival is reported, also one while another file is still read.
      if (!followed.has(translations)) {
        followed.add(translations);
        translations.onDidChange(changed);
      }
      translations
        .use(language)
        .catch(error => logError('Cannot change the language', error));
    }
  };
  new MutationObserver(change).observe(document.documentElement, {
    attributeFilter: ['lang'],
  });
  globalThis.window?.addEventListener('languagechange', change);
  return change;
}
